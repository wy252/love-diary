import express from 'express';
import cors from 'cors';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Render 挂载持久化磁盘时使用 RENDER_DATA_DIR，否则用本地 ./data
const DATA_ROOT = process.env.RENDER_DATA_DIR || __dirname;
const DATA_DIR = path.join(DATA_ROOT, 'data', 'rooms');
const BINDINGS_FILE = path.join(DATA_ROOT, 'data', 'user_bindings.json');

// Ensure data directory exists
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}
if (!fs.existsSync(path.dirname(BINDINGS_FILE))) {
  fs.mkdirSync(path.dirname(BINDINGS_FILE), { recursive: true });
}

// ─── User-Room Bindings ───
function loadBindings() {
  if (!fs.existsSync(BINDINGS_FILE)) return {};
  return JSON.parse(fs.readFileSync(BINDINGS_FILE, 'utf-8'));
}
function saveBindings(bindings) {
  fs.writeFileSync(BINDINGS_FILE, JSON.stringify(bindings, null, 2));
}
function getUserRoom(name) {
  return loadBindings()[name.toLowerCase()] || null;
}
function bindUser(name, roomCode) {
  const b = loadBindings();
  b[name.toLowerCase()] = roomCode;
  saveBindings(b);
}
function unbindUser(name) {
  const b = loadBindings();
  delete b[name.toLowerCase()];
  saveBindings(b);
}

const app = express();
app.use(cors());
app.use(express.json());

// ─── In-memory token store ───
// token -> { roomCode, userId }
const tokens = new Map();

// ─── Helpers ───
function generateCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += chars[crypto.randomInt(chars.length)];
  }
  return code;
}

function generateId() {
  return crypto.randomBytes(12).toString('hex');
}

function generateToken() {
  return crypto.randomBytes(24).toString('hex');
}

function hashPassword(password) {
  return crypto.createHash('sha256').update(password).digest('hex');
}

function getRoomPath(roomCode) {
  return path.join(DATA_DIR, `${roomCode}.json`);
}

function loadRoom(roomCode) {
  const p = getRoomPath(roomCode);
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, 'utf-8'));
}

function saveRoom(room) {
  fs.writeFileSync(getRoomPath(room.roomCode), JSON.stringify(room, null, 2));
}

function authRoom(req, roomCode) {
  const token = req.headers['x-auth-token'] || req.body?.token;
  if (!token) return null;
  const session = tokens.get(token);
  if (!session || session.roomCode !== roomCode) return null;
  return session;
}

// Strip passwords before sending room to client
function roomForClient(room) {
  return {
    roomCode: room.roomCode,
    members: room.members.map(m => ({
      id: m.id,
      name: m.name,
      avatar: m.avatar,
    })),
    diaries: room.diaries,
  };
}

// ─── API Routes ───

// Health check (for Render)
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', uptime: process.uptime() });
});

// Create room
app.post('/api/rooms/create', (req, res) => {
  const roomCode = generateCode();
  const room = {
    roomCode,
    createdAt: Date.now(),
    members: [],
    diaries: [],
    leaveRequest: null,
  };
  saveRoom(room);
  res.json({ roomCode });
});

// Get room members (public, no auth needed)
app.get('/api/rooms/:roomCode/members', (req, res) => {
  const { roomCode } = req.params;
  const room = loadRoom(roomCode);
  if (!room) return res.status(404).json({ error: '房间不存在' });
  res.json({
    members: room.members.map(m => ({ id: m.id, name: m.name, avatar: m.avatar })),
    leaveRequest: room.leaveRequest,
    memberCount: room.members.length,
  });
});

// Join room
app.post('/api/rooms/:roomCode/join', (req, res) => {
  const { roomCode } = req.params;
  const { name, avatar, password } = req.body;

  if (!name || !name.trim()) return res.status(400).json({ error: '请输入名字' });
  if (!password || password.trim().length < 2) return res.status(400).json({ error: '密码至少需要2个字符' });

  const room = loadRoom(roomCode);
  if (!room) return res.status(404).json({ error: '房间不存在，请检查房间码' });

  // Check if name already taken in this room
  if (room.members.some(m => m.name === name.trim())) {
    return res.status(409).json({ error: '这个名字已被使用，请换一个' });
  }

  if (room.members.length >= 2) {
    return res.status(400).json({ error: '房间已满（最多2人）' });
  }

  // Check if user is already bound to another room (by name)
  const boundRoom = getUserRoom(name.trim());
  if (boundRoom && boundRoom !== roomCode) {
    return res.status(409).json({ error: `你已绑定在房间 ${boundRoom} 中，请先解除绑定` });
  }

  const userId = generateId();
  room.members.push({
    id: userId,
    name: name.trim(),
    avatar: avatar || 'cat-blue',
    password: hashPassword(password.trim()),
    joinedAt: Date.now(),
  });
  saveRoom(room);

  const token = generateToken();
  tokens.set(token, { roomCode, userId });
  bindUser(name.trim(), roomCode);

  res.json({
    userId,
    token,
    myInfo: { id: userId, name: name.trim(), avatar: avatar || 'cat-blue' },
    partner: room.members.length === 2 ? (() => { const p = room.members.find(m => m.id !== userId); return { id: p.id, name: p.name, avatar: p.avatar }; })() : null,
  });
});

// Login
app.post('/api/rooms/:roomCode/login', (req, res) => {
  const { roomCode } = req.params;
  const { name, password } = req.body;

  const room = loadRoom(roomCode);
  if (!room) return res.status(404).json({ error: '房间不存在' });

  const member = room.members.find(m => m.name === name);
  if (!member) return res.status(401).json({ error: '该名字未注册，请先加入房间' });

  if (hashPassword(password) !== member.password) {
    return res.status(401).json({ error: '密码错误' });
  }

  const token = generateToken();
  tokens.set(token, { roomCode, userId: member.id });

  const partnerRaw = room.members.find(m => m.id !== member.id);
  const partner = partnerRaw ? { id: partnerRaw.id, name: partnerRaw.name, avatar: partnerRaw.avatar } : null;
  res.json({
    userId: member.id,
    token,
    myInfo: { id: member.id, name: member.name, avatar: member.avatar },
    partner,
  });
});

// Get room state (polling)
app.get('/api/rooms/:roomCode/state', (req, res) => {
  const { roomCode } = req.params;
  const session = authRoom(req, roomCode);
  if (!session) return res.status(401).json({ error: '未登录' });

  const room = loadRoom(roomCode);
  if (!room) return res.status(404).json({ error: '房间不存在' });

  const me = room.members.find(m => m.id === session.userId);
  const partner = room.members.find(m => m.id !== session.userId);

  res.json({
    myInfo: me ? { id: me.id, name: me.name, avatar: me.avatar } : null,
    partner: partner ? { id: partner.id, name: partner.name, avatar: partner.avatar } : null,
    diaries: room.diaries,
    leaveRequest: room.leaveRequest || null,
  });
});

// Create diary
app.post('/api/rooms/:roomCode/diaries', (req, res) => {
  const { roomCode } = req.params;
  const session = authRoom(req, roomCode);
  if (!session) return res.status(401).json({ error: '未登录' });

  const { mood, content, question } = req.body;
  if (!content || !content.trim()) return res.status(400).json({ error: '内容不能为空' });

  const room = loadRoom(roomCode);
  if (!room) return res.status(404).json({ error: '房间不存在' });

  const now = new Date();
  const diary = {
    id: generateId(),
    authorId: session.userId,
    date: `${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日`,
    time: `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`,
    mood: mood || '平静',
    content: content.trim(),
    question: question?.trim() || '',
    questionAnswer: null,
    createdAt: Date.now(),
    deleteRequest: null,
    correction: null,
  };

  room.diaries.unshift(diary);
  saveRoom(room);

  res.json({ diary });
});

// Answer question
app.put('/api/rooms/:roomCode/diaries/:diaryId/answer', (req, res) => {
  const { roomCode, diaryId } = req.params;
  const session = authRoom(req, roomCode);
  if (!session) return res.status(401).json({ error: '未登录' });

  const { answer } = req.body;
  if (!answer || !answer.trim()) return res.status(400).json({ error: '回答不能为空' });

  const room = loadRoom(roomCode);
  if (!room) return res.status(404).json({ error: '房间不存在' });

  const diary = room.diaries.find(d => d.id === diaryId);
  if (!diary) return res.status(404).json({ error: '日记不存在' });
  if (diary.authorId === session.userId) return res.status(400).json({ error: '不能回答自己的问题' });

  diary.questionAnswer = answer.trim();
  saveRoom(room);

  res.json({ diary });
});

// Correct diary
app.put('/api/rooms/:roomCode/diaries/:diaryId/correct', (req, res) => {
  const { roomCode, diaryId } = req.params;
  const session = authRoom(req, roomCode);
  if (!session) return res.status(401).json({ error: '未登录' });

  const { correctedContent, emoji } = req.body;
  if (!correctedContent || !correctedContent.trim()) return res.status(400).json({ error: '批改内容不能为空' });

  const room = loadRoom(roomCode);
  if (!room) return res.status(404).json({ error: '房间不存在' });

  const diary = room.diaries.find(d => d.id === diaryId);
  if (!diary) return res.status(404).json({ error: '日记不存在' });
  if (diary.authorId === session.userId) return res.status(400).json({ error: '不能批改自己的日记' });
  if (diary.correction) return res.status(400).json({ error: '已经批改过了' });

  diary.correction = {
    correctedBy: session.userId,
    correctedAt: Date.now(),
    correctedContent: correctedContent.trim(),
    emoji: emoji || '',
  };
  saveRoom(room);

  res.json({ diary });
});

// Request delete
app.post('/api/rooms/:roomCode/diaries/:diaryId/delete-request', (req, res) => {
  const { roomCode, diaryId } = req.params;
  const session = authRoom(req, roomCode);
  if (!session) return res.status(401).json({ error: '未登录' });

  const { reason } = req.body;
  if (!reason || !reason.trim()) return res.status(400).json({ error: '请写明删除原因' });

  const room = loadRoom(roomCode);
  if (!room) return res.status(404).json({ error: '房间不存在' });

  const diary = room.diaries.find(d => d.id === diaryId);
  if (!diary) return res.status(404).json({ error: '日记不存在' });
  if (diary.authorId !== session.userId) return res.status(400).json({ error: '只能删除自己的日记' });
  if (diary.deleteRequest) return res.status(400).json({ error: '已有待审批的删除请求' });

  diary.deleteRequest = {
    reason: reason.trim(),
    requestedBy: session.userId,
    requestedAt: Date.now(),
  };
  saveRoom(room);

  res.json({ diary });
});

// Approve/reject delete
app.post('/api/rooms/:roomCode/diaries/:diaryId/delete-approve', (req, res) => {
  const { roomCode, diaryId } = req.params;
  const session = authRoom(req, roomCode);
  if (!session) return res.status(401).json({ error: '未登录' });

  const { approve } = req.body;

  const room = loadRoom(roomCode);
  if (!room) return res.status(404).json({ error: '房间不存在' });

  const diary = room.diaries.find(d => d.id === diaryId);
  if (!diary) return res.status(404).json({ error: '日记不存在' });
  if (!diary.deleteRequest) return res.status(400).json({ error: '没有待审批的删除请求' });
  if (diary.deleteRequest.requestedBy === session.userId) return res.status(400).json({ error: '不能审批自己的删除请求' });

  if (approve) {
    room.diaries = room.diaries.filter(d => d.id !== diaryId);
  } else {
    diary.deleteRequest = null;
  }
  saveRoom(room);

  res.json({ success: true, diary: approve ? null : diary });
});

// Change password
app.put('/api/rooms/:roomCode/change-password', (req, res) => {
  const { roomCode } = req.params;
  const session = authRoom(req, roomCode);
  if (!session) return res.status(401).json({ error: '未登录' });

  const { currentPassword, newPassword } = req.body;
  if (!newPassword || newPassword.trim().length < 2) return res.status(400).json({ error: '新密码至少需要2个字符' });

  const room = loadRoom(roomCode);
  if (!room) return res.status(404).json({ error: '房间不存在' });

  const member = room.members.find(m => m.id === session.userId);
  if (!member) return res.status(404).json({ error: '用户不存在' });

  if (hashPassword(currentPassword) !== member.password) {
    return res.status(401).json({ error: '当前密码不正确' });
  }

  member.password = hashPassword(newPassword.trim());
  saveRoom(room);

  res.json({ success: true });
});

// Request to leave/unbind room
app.post('/api/rooms/:roomCode/leave-request', (req, res) => {
  const { roomCode } = req.params;
  const session = authRoom(req, roomCode);
  if (!session) return res.status(401).json({ error: '未登录' });

  const room = loadRoom(roomCode);
  if (!room) return res.status(404).json({ error: '房间不存在' });

  const member = room.members.find(m => m.id === session.userId);
  if (!member) return res.status(404).json({ error: '用户不存在' });

  if (room.leaveRequest) return res.status(400).json({ error: '已有待审批的解绑请求' });

  room.leaveRequest = {
    requestedBy: session.userId,
    requesterName: member.name,
    requestedAt: Date.now(),
    reason: req.body.reason || '',
  };
  saveRoom(room);

  res.json({ success: true, leaveRequest: room.leaveRequest });
});

// Approve/reject leave request
app.post('/api/rooms/:roomCode/leave-approve', (req, res) => {
  const { roomCode } = req.params;
  const session = authRoom(req, roomCode);
  if (!session) return res.status(401).json({ error: '未登录' });

  const { approve } = req.body;

  const room = loadRoom(roomCode);
  if (!room) return res.status(404).json({ error: '房间不存在' });
  if (!room.leaveRequest) return res.status(400).json({ error: '没有待审批的解绑请求' });
  if (room.leaveRequest.requestedBy === session.userId) {
    return res.status(400).json({ error: '不能审批自己发起的解绑请求' });
  }

  if (approve) {
    // Remove the requesting user from the room and unbind
    const leavingMember = room.members.find(m => m.id === room.leaveRequest.requestedBy);
    room.members = room.members.filter(m => m.id !== room.leaveRequest.requestedBy);
    if (leavingMember) unbindUser(leavingMember.name);
    room.leaveRequest = null;
    saveRoom(room);
  } else {
    room.leaveRequest = null;
    saveRoom(room);
  }

  res.json({ success: true, room: roomForClient(room) });
});

// ─── Serve static frontend in production ───
const staticDir = path.join(__dirname, 'dist');
const staticDirAlt = path.join(__dirname, '..', 'dist');
const finalStaticDir = fs.existsSync(staticDir) ? staticDir : (fs.existsSync(staticDirAlt) ? staticDirAlt : null);
if (finalStaticDir) {
  app.use(express.static(finalStaticDir));
  app.get('*', (req, res) => {
    if (!req.path.startsWith('/api')) {
      res.sendFile(path.join(finalStaticDir, 'index.html'));
    }
  });
}

const PORT = process.env.PORT || 3002;
app.listen(PORT, () => {
  console.log(`📓 恋恋笔记本服务已启动: http://localhost:${PORT}`);
});
