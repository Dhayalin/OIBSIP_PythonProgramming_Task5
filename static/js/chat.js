(function () {
  const myUsername = document.body.dataset.username;

  // --------------------------------------------------------------------
  // Minimal Socket.IO-style wrapper around a native WebSocket so the rest
  // of this file can just do socket.emit(type, payload) / socket.on(type, cb)
  // --------------------------------------------------------------------
  class NovaSocket {
    constructor(url) {
      this.url = url;
      this.handlers = {};
      this.queue = [];
      this.reconnectDelay = 1000;
      this._connect();
    }

    _connect() {
      this.ws = new WebSocket(this.url);
      this.ws.onopen = () => {
        this.reconnectDelay = 1000;
        this._emitLocal("_open");
        this.queue.forEach((msg) => this.ws.send(msg));
        this.queue = [];
      };
      this.ws.onmessage = (evt) => {
        let data;
        try {
          data = JSON.parse(evt.data);
        } catch (e) {
          return;
        }
        this._emitLocal(data.type, data);
      };
      this.ws.onclose = () => {
        this._emitLocal("_close");
        setTimeout(() => this._connect(), this.reconnectDelay);
        this.reconnectDelay = Math.min(this.reconnectDelay * 1.6, 10000);
      };
      this.ws.onerror = () => {};
    }

    on(type, handler) {
      (this.handlers[type] = this.handlers[type] || []).push(handler);
    }

    _emitLocal(type, data) {
      (this.handlers[type] || []).forEach((h) => h(data));
    }

    emit(type, payload = {}) {
      const msg = JSON.stringify({ type, ...payload });
      if (this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(msg);
      } else {
        this.queue.push(msg);
      }
    }
  }

  const wsProto = location.protocol === "https:" ? "wss://" : "ws://";
  const socket = new NovaSocket(`${wsProto}${location.host}/ws`);

  const statusEl = document.getElementById("connection-status");
  socket.on("_open", () => {
    statusEl.textContent = "online";
    statusEl.className = "online";
  });
  socket.on("_close", () => {
    statusEl.textContent = "reconnecting…";
    statusEl.className = "offline";
  });

  const roomListEl = document.getElementById("room-list");
  const messagesEl = document.getElementById("messages");
  const roomTitleEl = document.getElementById("room-title");
  const typingEl = document.getElementById("typing-indicator");
  const inputEl = document.getElementById("message-input");
  const sendBtn = document.getElementById("send-btn");
  const emojiBtn = document.getElementById("emoji-btn");
  const emojiPanel = document.getElementById("emoji-panel");
  const attachBtn = document.getElementById("attach-btn");
  const fileInput = document.getElementById("file-input");
  const notifBtn = document.getElementById("notif-btn");
  const newRoomForm = document.getElementById("new-room-form");
  const newRoomInput = document.getElementById("new-room-name");
  const toastStack = document.getElementById("toast-stack");

  let rooms = [];
  let currentRoom = null;         // { id, name }
  const unreadCounts = {};        // room_id -> count
  let typingTimeout = null;
  let lastTypingSent = 0;

  // ------------------------------------------------------------------
  // Emoji picker
  // ------------------------------------------------------------------
  const EMOJIS = [
    "😀","😁","😂","🤣","😊","😍","😘","😜","🤔","😎",
    "😢","😭","😡","😱","🥳","😴","🤗","🙄","😇","🤩",
    "👍","👎","👏","🙌","🙏","💪","🤝","✌️","👋","🤙",
    "❤️","🔥","🎉","✨","⭐","💯","✅","❌","⚡","🌈",
    "🍕","☕","🍺","🎂","🚀","💻","📷","🎵","🎮","📎",
  ];

  EMOJIS.forEach((e) => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = e;
    b.addEventListener("click", () => {
      insertAtCursor(inputEl, e);
      inputEl.focus();
      updateSendState();
    });
    emojiPanel.appendChild(b);
  });

  emojiBtn.addEventListener("click", () => {
    emojiPanel.classList.toggle("open");
  });

  document.addEventListener("click", (e) => {
    if (!emojiPanel.contains(e.target) && e.target !== emojiBtn) {
      emojiPanel.classList.remove("open");
    }
  });

  function insertAtCursor(el, text) {
    const start = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? el.value.length;
    el.value = el.value.slice(0, start) + text + el.value.slice(end);
    const pos = start + text.length;
    el.setSelectionRange(pos, pos);
  }

  // ------------------------------------------------------------------
  // Composer
  // ------------------------------------------------------------------
  function updateSendState() {
    sendBtn.disabled = inputEl.value.trim().length === 0 || !currentRoom;
  }

  inputEl.addEventListener("input", () => {
    updateSendState();
    inputEl.style.height = "auto";
    inputEl.style.height = Math.min(inputEl.scrollHeight, 120) + "px";

    const now = Date.now();
    if (currentRoom && now - lastTypingSent > 1500) {
      socket.emit("typing", { room_id: currentRoom.id });
      lastTypingSent = now;
    }
  });

  inputEl.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  });

  sendBtn.addEventListener("click", sendMessage);

  function sendMessage() {
    const text = inputEl.value.trim();
    if (!text || !currentRoom) return;
    socket.emit("send_message", { room_id: currentRoom.id, content: text });
    inputEl.value = "";
    inputEl.style.height = "auto";
    updateSendState();
  }

  // ------------------------------------------------------------------
  // File upload (plain HTTP POST; the server broadcasts the result
  // over the WebSocket to everyone in the room, including us)
  // ------------------------------------------------------------------
  attachBtn.addEventListener("click", () => fileInput.click());

  fileInput.addEventListener("change", async () => {
    const file = fileInput.files[0];
    if (!file || !currentRoom) return;

    const formData = new FormData();
    formData.append("file", file);
    formData.append("room_id", currentRoom.id);

    attachBtn.textContent = "⏳";
    try {
      const res = await fetch("/api/upload", { method: "POST", body: formData });
      const data = await res.json();
      if (!res.ok) {
        showToast("Upload failed", data.error || "Something went wrong.");
      }
    } catch (err) {
      showToast("Upload failed", "Network error while uploading.");
    } finally {
      attachBtn.textContent = "📎";
      fileInput.value = "";
    }
  });

  // ------------------------------------------------------------------
  // Rooms
  // ------------------------------------------------------------------
  async function loadRooms(selectId) {
    const res = await fetch("/api/rooms");
    rooms = await res.json();
    socket.emit("join_rooms", { room_ids: rooms.map((r) => r.id) });
    const target = selectId
      ? rooms.find((r) => r.id === selectId)
      : (currentRoom ? rooms.find((r) => r.id === currentRoom.id) : rooms[0]);
    if (target && (!currentRoom || currentRoom.id !== target.id)) {
      switchRoom(target);
    } else {
      renderRoomList();
    }
  }

  function renderRoomList() {
    roomListEl.innerHTML = "";
    rooms.forEach((room) => {
      const item = document.createElement("div");
      item.className = "room-item" + (currentRoom && currentRoom.id === room.id ? " active" : "");
      const unread = unreadCounts[room.id] || 0;
      item.innerHTML =
        `<span><span class="room-hash">#</span>${escapeHtml(room.name)}</span>` +
        (unread > 0 ? `<span class="badge">${unread}</span>` : "");
      item.addEventListener("click", () => switchRoom(room));
      roomListEl.appendChild(item);
    });
  }

  function switchRoom(room) {
    if (currentRoom && currentRoom.id === room.id) return;
    currentRoom = room;
    unreadCounts[room.id] = 0;
    roomTitleEl.textContent = "# " + room.name;
    inputEl.placeholder = `Message #${room.name}`;
    messagesEl.innerHTML = "";
    typingEl.textContent = "";
    updateSendState();
    socket.emit("get_history", { room_id: room.id });
    renderRoomList();
  }

  newRoomForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = newRoomInput.value.trim();
    if (!name) return;
    const res = await fetch("/api/rooms", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    const data = await res.json();
    if (!res.ok) {
      showToast("Couldn't create room", data.error || "Try a different name.");
      return;
    }
    newRoomInput.value = "";
    await loadRooms(data.id);
  });

  socket.on("room_created", (room) => {
    socket.emit("join_rooms", { room_ids: [room.id] });
    if (!rooms.some((r) => r.id === room.id)) {
      rooms.push(room);
      rooms.sort((a, b) => a.name.localeCompare(b.name));
      renderRoomList();
    }
  });

  // ------------------------------------------------------------------
  // Messages
  // ------------------------------------------------------------------
  socket.on("history", (data) => {
    if (!currentRoom || data.room_id !== currentRoom.id) return;
    messagesEl.innerHTML = "";
    data.messages.forEach(renderMessage);
    scrollToBottom();
  });

  socket.on("receive_message", (msg) => {
    const viewingThisRoom = !!currentRoom && msg.room_id === currentRoom.id;

    if (viewingThisRoom) {
      renderMessage(msg);
      scrollToBottom();
      typingEl.textContent = "";
    }

    if (msg.username !== myUsername) {
      if (!viewingThisRoom) {
        unreadCounts[msg.room_id] = (unreadCounts[msg.room_id] || 0) + 1;
        renderRoomList();
      }
      notify(msg, viewingThisRoom);
    }
  });

  socket.on("typing", (data) => {
    if (!currentRoom || data.room_id !== currentRoom.id) return;
    typingEl.textContent = `${data.username} is typing…`;
    clearTimeout(typingTimeout);
    typingTimeout = setTimeout(() => (typingEl.textContent = ""), 2000);
  });

  function renderMessage(msg) {
    const row = document.createElement("div");
    row.className = "msg";

    const avatar = document.createElement("div");
    avatar.className = "avatar";
    avatar.style.background = msg.color || "#2ecc87";
    avatar.textContent = (msg.username || "?")[0].toUpperCase();

    const body = document.createElement("div");
    body.className = "msg-body";

    const meta = document.createElement("div");
    meta.className = "msg-meta";
    meta.innerHTML =
      `<span class="msg-sender" style="color:${msg.color || "#2ecc87"}">${escapeHtml(msg.username)}</span>` +
      `<span class="msg-time">${escapeHtml(msg.time || "")}</span>`;

    const bubble = document.createElement("div");
    bubble.className = "msg-bubble";

    if (msg.kind === "image") {
      bubble.innerHTML = `<img src="${msg.media_url}" alt="shared image">`;
    } else if (msg.kind === "video") {
      bubble.innerHTML = `<video src="${msg.media_url}" controls></video>`;
    } else {
      bubble.textContent = msg.content || "";
    }

    body.appendChild(meta);
    body.appendChild(bubble);
    row.appendChild(avatar);
    row.appendChild(body);
    messagesEl.appendChild(row);
  }

  function scrollToBottom() {
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  // ------------------------------------------------------------------
  // Notifications: desktop Notification API + in-app toast
  // ------------------------------------------------------------------
  function updateNotifBtn() {
    if (!("Notification" in window)) {
      notifBtn.style.display = "none";
      return;
    }
    notifBtn.textContent = Notification.permission === "granted" ? "🔔" : "🔕";
  }

  notifBtn.addEventListener("click", async () => {
    if (!("Notification" in window)) return;
    if (Notification.permission === "default") {
      await Notification.requestPermission();
      updateNotifBtn();
    } else {
      showToast("Notifications", "Desktop notifications are controlled by your browser's site settings.");
    }
  });

  function notify(msg, viewingThisRoom) {
    const body = msg.kind === "text" ? msg.content : `sent a ${msg.kind}`;
    if (document.hidden || !viewingThisRoom) {
      if ("Notification" in window && Notification.permission === "granted") {
        new Notification(`${msg.username} • Nova Chat`, { body });
      }
    }
    if (!viewingThisRoom) {
      showToast(msg.username, body);
    }
  }

  function showToast(title, body) {
    const el = document.createElement("div");
    el.className = "toast";
    el.innerHTML = `<b>${escapeHtml(title)}</b><br>${escapeHtml(body || "")}`;
    toastStack.appendChild(el);
    setTimeout(() => el.remove(), 4500);
  }

  function escapeHtml(str) {
    const div = document.createElement("div");
    div.textContent = str ?? "";
    return div.innerHTML;
  }

  // ------------------------------------------------------------------
  // Boot
  // ------------------------------------------------------------------
  updateNotifBtn();
  socket.on("_open", () => loadRooms());
})();
