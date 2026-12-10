require("dotenv").config();
const express = require("express");
const axios = require("axios");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const app = express();
app.use(express.json());
app.use(require("cors")());

// ==================== КОНФИГ ====================
const BOT_TOKEN = process.env.BOT_TOKEN;
const ADMIN_IDS = (process.env.ADMIN_IDS || "").split(",").map(s => s.trim()).filter(Boolean);
const CRYPTO_PAY_TOKEN = process.env.CRYPTO_PAY_TOKEN;
const PREMIUM_PRICE_STARS = 50;
const PREMIUM_PRICE_USD = 1;

const DATA_FILE = path.join(__dirname, "data.json");
let data = loadData();

function loadData() {
  try {
    if (fs.existsSync(DATA_FILE)) return JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  } catch (e) {}
  return { channels: [], premiumUsers: {}, grantedByAdmin: {} };
}

function saveData() {
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
}

// ==================== ВЕРИФИКАЦИЯ TELEGRAM ====================
function verifyTelegramInitData(initData) {
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get("hash");
    params.delete("hash");
    const dataCheckString = [...params.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join("\n");
    const secret = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
    const calculated = crypto.createHmac("sha256", secret).update(dataCheckString).digest("hex");
    if (calculated !== hash) return null;
    const userStr = params.get("user");
    return userStr ? JSON.parse(userStr) : null;
  } catch (e) { return null; }
}

function authMiddleware(req, res, next) {
  const initData = req.headers["x-telegram-init-data"];
  if (!initData) return res.status(401).json({ error: "No init data" });
  const user = verifyTelegramInitData(initData);
  if (!user) return res.status(401).json({ error: "Invalid init data" });
  req.telegramUser = user;
  next();
}

// ==================== API ====================
app.get("/api/check-subscription", authMiddleware, async (req, res) => {
  try {
    const user = req.telegramUser;
    const channels = data.channels;
    if (!channels.length) return res.json({ required: false, subscribed: true, channels: [] });
    for (const ch of channels) {
      const chatId = ch.startsWith("@") ? ch : `@${ch}`;
      const url = `https://api.telegram.org/bot${BOT_TOKEN}/getChatMember?chat_id=${encodeURIComponent(chatId)}&user_id=${user.id}`;
      const resp = await axios.get(url);
      const status = resp.data?.result?.status;
      const ok = ["member", "administrator", "creator"].includes(status);
      if (!ok) return res.json({ required: true, subscribed: false, channels });
    }
    res.json({ required: true, subscribed: true, channels });
  } catch (e) {
    console.error("Subscription check error:", e.message);
    res.json({ required: true, subscribed: true, channels: data.channels });
  }
});

app.get("/api/user/status", authMiddleware, (req, res) => {
  const user = req.telegramUser;
  const prem = data.premiumUsers[String(user.id)];
  res.json({ premium: !!prem, source: prem?.source || null, since: prem?.since || null });
});

app.post("/api/create-invoice-stars", authMiddleware, async (req, res) => {
  try {
    const user = req.telegramUser;
    const url = `https://api.telegram.org/bot${BOT_TOKEN}/createInvoiceLink`;
    const body = {
      title: "Premium доступ",
      description: "Разблокировка всех премиум-функций навсегда",
      payload: `premium_${user.id}_${Date.now()}`,
      currency: "XTR",
      prices: [{ label: "Premium", amount: PREMIUM_PRICE_STARS }]
    };
    const resp = await axios.post(url, body);
    if (!resp.data.ok) throw new Error(resp.data.description || "Telegram error");
    res.json({ invoiceLink: resp.data.result });
  } catch (e) {
    console.error("Stars invoice error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/create-invoice-crypto", authMiddleware, async (req, res) => {
  try {
    const user = req.telegramUser;
    const { amount, currency } = req.body;
    const url = "https://pay.crypt.bot/api/createInvoice";
    const body = {
      currency_type: "fiat",
      fiat: currency || "USD",
      amount: String(amount || PREMIUM_PRICE_USD),
      description: "Premium доступ в приложении «Конверт»",
      payload: `premium_${user.id}_${Date.now()}`,
      paid_btn_name: "openBot",
      paid_btn_url: `https://t.me/${process.env.BOT_USERNAME || "your_bot"}`
    };
    const resp = await axios.post(url, body, {
      headers: { "Crypto-Pay-API-Token": CRYPTO_PAY_TOKEN }
    });
    if (!resp.data.ok) throw new Error(resp.data.error?.message || "CryptoPay error");
    res.json({ payUrl: resp.data.result.bot_invoice_url });
  } catch (e) {
    console.error("Crypto invoice error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/crypto-webhook", async (req, res) => {
  try {
    const { update_type, payload } = req.body;
    if (update_type === "invoice_paid" && payload?.payload) {
      const m = payload.payload.match(/^premium_(\d+)_/);
      if (m) {
        const userId = m[1];
        data.premiumUsers[userId] = { source: "crypto", since: Date.now() };
        saveData();
      }
    }
    res.sendStatus(200);
  } catch (e) { res.sendStatus(500); }
});

// ==================== АДМИН ====================
function adminMiddleware(req, res, next) {
  const user = req.telegramUser;
  if (!user || !ADMIN_IDS.includes(String(user.id))) {
    return res.status(403).json({ error: "Forbidden" });
  }
  next();
}

app.get("/api/admin/check", authMiddleware, (req, res) => {
  const user = req.telegramUser;
  res.json({ admin: ADMIN_IDS.includes(String(user.id)) });
});

app.get("/api/admin/state", authMiddleware, adminMiddleware, (req, res) => {
  res.json({
    channels: data.channels,
    premiumUsers: Object.keys(data.premiumUsers)
  });
});

app.post("/api/admin/grant-premium", authMiddleware, adminMiddleware, (req, res) => {
  const { userId } = req.body;
  if (!userId) return res.status(400).json({ error: "userId required" });
  data.premiumUsers[String(userId)] = { source: "admin", since: Date.now() };
  data.grantedByAdmin[String(userId)] = true;
  saveData();
  res.json({ ok: true });
});

app.post("/api/admin/revoke-premium", authMiddleware, adminMiddleware, (req, res) => {
  const { userId } = req.body;
  delete data.premiumUsers[String(userId)];
  delete data.grantedByAdmin[String(userId)];
  saveData();
  res.json({ ok: true });
});

app.post("/api/admin/set-channels", authMiddleware, adminMiddleware, (req, res) => {
  const { channels } = req.body;
  data.channels = Array.isArray(channels) ? channels : [];
  saveData();
  res.json({ ok: true });
});

// ==================== СТАТИКА ====================
app.use(express.static(path.join(__dirname)));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
