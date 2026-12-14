// ============================================================
// YouTube Thumbnail, Channel Branding & Video Info Bot v2.0
// Hosted on Cloudflare Workers + KV (BOT_KV)
// Features:
// 1. Auto Video ID extraction (Normal, Shorts, Live, Embed, youtu.be)
// 2. Instant Thumbnail Photo + Colored Inline Buttons (primary, success, danger)
// 3. 4 Quality Options: 4K/HD, HQ, Medium, Direct Link
// 4. Ready-to-copy Caption + Hashtag, Tags & Description Extractor
// 5. YouTube Channel Logo & Banner Extractor (@handle / channel URL)
// 6. Inline Mode Support (@YourBot <youtube-link>)
// 7. Dynamic Force-Join Channel & Custom Footer (Set/Toggle inside Bot)
// 8. Admin Panel (/admin): Total Users, Text/Photo Broadcast, Force-Join, Footer
// ============================================================

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // 1. Webhook Setup Endpoint (includes inline_query)
    if (url.pathname === "/setup") {
      if (!env.BOT_TOKEN) {
        return new Response("❌ BOT_TOKEN environment variable is missing!", { status: 400 });
      }
      const webhookUrl = `${url.origin}/webhook`;
      const tgRes = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/setWebhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: webhookUrl,
          allowed_updates: ["message", "callback_query", "inline_query"]
        })
      });
      const tgData = await tgRes.json();
      return new Response(JSON.stringify({ webhookUrl, telegram: tgData }, null, 2), {
        headers: { "Content-Type": "application/json" }
      });
    }

    // 2. Health Check
    if (url.pathname === "/" && request.method === "GET") {
      return new Response("✅ YouTube Thumbnail & Channel Info Bot v2.0 is running 24/7!", {
        status: 200
      });
    }

    // 3. Telegram Webhook Handler
    if (url.pathname === "/webhook" && request.method === "POST") {
      try {
        const update = await request.json();
        ctx.waitUntil(handleUpdate(update, env));
        return new Response("OK", { status: 200 });
      } catch (err) {
        return new Response("Bad Request", { status: 400 });
      }
    }

    return new Response("Not Found", { status: 404 });
  }
};

// -------------------- Telegram API Helper --------------------
async function tg(env, method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  return res.json();
}

function escapeHtml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// -------------------- KV Data Helpers --------------------
async function getSettings(env) {
  const raw = await env.BOT_KV.get("settings");
  if (!raw) {
    return {
      forceJoinEnabled: false,
      forceJoinChat: "",
      forceJoinLink: "",
      footerEnabled: true,
      footerText: "🔥 Powered by @NOYONVERSE"
    };
  }
  return JSON.parse(raw);
}

async function saveSettings(env, settings) {
  await env.BOT_KV.put("settings", JSON.stringify(settings));
}

async function registerUser(env, user) {
  if (!user || user.is_bot) return;
  const userKey = `user:${user.id}`;
  const existing = await env.BOT_KV.get(userKey);
  if (!existing) {
    await env.BOT_KV.put(
      userKey,
      JSON.stringify({
        id: user.id,
        first_name: user.first_name || "",
        username: user.username || "",
        joined_at: Date.now()
      })
    );
    const countRaw = await env.BOT_KV.get("user_count");
    const count = parseInt(countRaw || "0", 10) + 1;
    await env.BOT_KV.put("user_count", String(count));
  }
}

async function getAllUserIds(env) {
  const ids = [];
  let cursor = undefined;
  do {
    const list = await env.BOT_KV.list({ prefix: "user:", cursor });
    for (const key of list.keys) {
      ids.push(key.name.replace("user:", ""));
    }
    cursor = list.list_complete ? undefined : list.cursor;
  } while (cursor);
  return ids;
}

// -------------------- Force Join Checker --------------------
async function checkForceJoin(env, userId, settings) {
  if (!settings.forceJoinEnabled || !settings.forceJoinChat) return true;
  if (String(userId) === String(env.ADMIN_ID)) return true;

  try {
    const res = await tg(env, "getChatMember", {
      chat_id: settings.forceJoinChat,
      user_id: userId
    });
    if (!res.ok) return true;
    const status = res.result.status;
    return ["creator", "administrator", "member", "restricted"].includes(status);
  } catch (e) {
    return true;
  }
}

function getForceJoinKeyboard(settings, pendingPayload = "") {
  let joinUrl = settings.forceJoinLink;
  if (!joinUrl && settings.forceJoinChat.startsWith("@")) {
    joinUrl = `https://t.me/${settings.forceJoinChat.slice(1)}`;
  }
  const rows = [];
  if (joinUrl) {
    rows.push([
      {
        text: "📢 Join Channel",
        url: joinUrl,
        style: "primary"
      }
    ]);
  }
  rows.push([
    {
      text: "✅ Try Again",
      callback_data: pendingPayload ? `verify:${pendingPayload}` : "verify:start",
      style: "success"
    }
  ]);
  return { inline_keyboard: rows };
}

// -------------------- YouTube Video & Channel Extractors --------------------
function extractYouTubeId(text) {
  if (!text) return null;
  const patterns = [
    /(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/shorts\/|youtube\.com\/live\/|youtube\.com\/embed\/|youtube\.com\/v\/)([a-zA-Z0-9_-]{11})/,
    /[?&]v=([a-zA-Z0-9_-]{11})/
  ];
  for (const regex of patterns) {
    const match = text.match(regex);
    if (match && match[1]) return match[1];
  }
  return null;
}

function extractYouTubeChannelUrl(text) {
  if (!text) return null;
  const match = text.match(
    /(https?:\/\/(?:www\.|m\.)?youtube\.com\/(?:@[a-zA-Z0-9_.-]+|channel\/[a-zA-Z0-9_-]+|c\/[a-zA-Z0-9_.-]+|user\/[a-zA-Z0-9_.-]+))/i
  );
  return match ? match[1] : null;
}

function extractHashtags(text = "") {
  if (!text) return [];
  const matches = text.match(/#[\p{L}\p{N}_]+/gu) || [];
  return [...new Set(matches)];
}

async function fetchYouTubeInfo(videoId) {
  const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
  let title = "YouTube Video";
  let author = "YouTube Channel";
  let authorUrl = "";
  let description = "";
  let tags = [];

  try {
    const oembedRes = await fetch(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(watchUrl)}&format=json`
    );
    if (oembedRes.ok) {
      const oData = await oembedRes.json();
      if (oData.title) title = oData.title;
      if (oData.author_name) author = oData.author_name;
      if (oData.author_url) authorUrl = oData.author_url;
    }
  } catch (e) {}

  try {
    const pageRes = await fetch(watchUrl, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
        "Accept-Language": "en-US,en;q=0.9"
      }
    });
    if (pageRes.ok) {
      const html = await pageRes.text();
      const playerMatch = html.match(/ytInitialPlayerResponse\s*=\s*(\{.+?\});/s);
      if (playerMatch && playerMatch[1]) {
        const playerData = JSON.parse(playerMatch[1]);
        const vd = playerData.videoDetails || {};
        if (vd.title) title = vd.title;
        if (vd.author) author = vd.author;
        if (vd.channelId && !authorUrl) {
          authorUrl = `https://www.youtube.com/channel/${vd.channelId}`;
        }
        if (vd.shortDescription) description = vd.shortDescription;
        if (Array.isArray(vd.keywords)) tags = vd.keywords;
      }
    }
  } catch (e) {}

  const hashtags = extractHashtags(description);
  return { videoId, watchUrl, title, author, authorUrl, description, tags, hashtags };
}

async function fetchChannelBranding(channelUrl) {
  try {
    const res = await fetch(channelUrl, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
        "Accept-Language": "en-US,en;q=0.9"
      }
    });
    if (!res.ok) return null;
    const html = await res.text();

    let name = "YouTube Channel";
    let logoUrl = "";
    let bannerUrl = "";

    const ogTitle = html.match(/<meta property="og:title" content="([^"]+)"/i);
    if (ogTitle && ogTitle[1]) name = ogTitle[1];

    const ogImage = html.match(/<meta property="og:image" content="([^"]+)"/i);
    if (ogImage && ogImage[1]) {
      logoUrl = ogImage[1].replace(/=s\d+-c-k-c0x00ffffff-no-rj.*/, "=s800-c-k-c0x00ffffff-no-rj");
    }

    const bannerMatch = html.match(/"banner":\{"thumbnails":\[(.*?)\]\}/s);
    if (bannerMatch && bannerMatch[1]) {
      const urls = [...bannerMatch[1].matchAll(/"url":"(https:[^"]+)"/g)].map((m) =>
        m[1].replace(/\\u0026/g, "&")
      );
      if (urls.length > 0) {
        bannerUrl = urls[urls.length - 1];
      }
    }

    if (!logoUrl && !bannerUrl) return null;
    return { name, channelUrl, logoUrl, bannerUrl };
  } catch (e) {
    return null;
  }
}

function buildVideoCaption(info, settings) {
  let text = `🎬 <b>${escapeHtml(info.title)}</b>\n\n`;
  if (info.authorUrl) {
    text += `📺 <b>Channel:</b> <a href="${escapeHtml(info.authorUrl)}">${escapeHtml(info.author)}</a>\n`;
  } else {
    text += `📺 <b>Channel:</b> ${escapeHtml(info.author)}\n`;
  }
  text += `🔗 <b>Video Link:</b> ${escapeHtml(info.watchUrl)}\n`;
  text += `🆔 <b>Video ID:</b> <code>${info.videoId}</code>`;

  if (settings.footerEnabled && settings.footerText) {
    text += `\n\n${escapeHtml(settings.footerText)}`;
  }
  return text;
}

function getThumbnailKeyboard(videoId) {
  const maxUrl = `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`;
  return {
    inline_keyboard: [
      [
        {
          text: "🖼 4K / HD",
          callback_data: `q:maxresdefault:${videoId}`,
          style: "primary"
        },
        {
          text: "📸 HQ (SD)",
          callback_data: `q:sddefault:${videoId}`,
          style: "success"
        }
      ],
      [
        {
          text: "🎞 Medium",
          callback_data: `q:hqdefault:${videoId}`,
          style: "primary"
        },
        {
          text: "🌐 Direct Link",
          url: maxUrl,
          style: "success"
        }
      ],
      [
        {
          text: "🏷 Hashtags, Tags & Info",
          callback_data: `meta:${videoId}`,
          style: "danger"
        }
      ]
    ]
  };
}

// -------------------- Main Update Router --------------------
async function handleUpdate(update, env) {
  if (update.inline_query) {
    await handleInlineQuery(update.inline_query, env);
  } else if (update.message) {
    await handleMessage(update.message, env);
  } else if (update.callback_query) {
    await handleCallback(update.callback_query, env);
  }
}

// -------------------- Inline Mode Handler --------------------
async function handleInlineQuery(iq, env) {
  const query = (iq.query || "").trim();
  await registerUser(env, iq.from);
  const settings = await getSettings(env);

  const videoId = extractYouTubeId(query);
  if (!videoId) {
    await tg(env, "answerInlineQuery", {
      inline_query_id: iq.id,
      results: [
        {
          type: "article",
          id: "help_inline",
          title: "🎬 যেকোনো YouTube ভিডিওর লিংক পেস্ট করুন",
          description: "উদাহরণ: @YourBot https://youtu.be/dQw4w9WgXcQ",
          input_message_content: {
            message_text:
              "🎬 যেকোনো চ্যাটে বটের ইউজারনেম লিখে পাশে একটি YouTube ভিডিও লিংক পেস্ট করলে সাথে সাথে HD থাম্বনেইল ও ক্যাপশন চলে আসবে!"
          }
        }
      ],
      cache_time: 5
    });
    return;
  }

  const info = await fetchYouTubeInfo(videoId);
  const caption = buildVideoCaption(info, settings);
  const maxThumb = `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`;
  const hqThumb = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

  const results = [
    {
      type: "photo",
      id: `hd_${videoId}`,
      photo_url: maxThumb,
      thumb_url: hqThumb,
      title: `🖼 4K/HD: ${info.title}`,
      description: `📺 ${info.author}`,
      caption: caption,
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          [
            {
              text: "🌐 Open HD Thumbnail",
              url: maxThumb,
              style: "primary"
            },
            {
              text: "▶️ Watch on YouTube",
              url: info.watchUrl,
              style: "danger"
            }
          ]
        ]
      }
    },
    {
      type: "article",
      id: `cap_${videoId}`,
      title: `📝 কপি-রেডি পোস্ট ক্যাপশন: ${info.title}`,
      description: `📺 ${info.author} • ট্যাপ করলে শুধু ক্যাপশন ও লিংক যাবে`,
      thumb_url: hqThumb,
      input_message_content: {
        message_text: caption,
        parse_mode: "HTML"
      }
    }
  ];

  await tg(env, "answerInlineQuery", {
    inline_query_id: iq.id,
    results: results,
    cache_time: 10
  });
}

// -------------------- Message Handler --------------------
async function handleMessage(msg, env) {
  const chatId = msg.chat.id;
  const userId = msg.from?.id;
  const text = (msg.text || msg.caption || "").trim();
  const isAdmin = String(userId) === String(env.ADMIN_ID);

  await registerUser(env, msg.from);
  const settings = await getSettings(env);

  // Check Admin Multi-Step Input States (Supports Text & Photo for Broadcast)
  if (isAdmin && !text.startsWith("/")) {
    const adminState = await env.BOT_KV.get(`state:${userId}`);
    if (adminState) {
      await handleAdminStateInput(env, chatId, userId, msg, adminState, settings);
      return;
    }
  }

  // /start command
  if (text.startsWith("/start")) {
    await env.BOT_KV.delete(`state:${userId}`);
    const joined = await checkForceJoin(env, userId, settings);
    if (!joined) {
      await tg(env, "sendMessage", {
        chat_id: chatId,
        text: "⚠️ <b>বটটি ব্যবহার করতে প্রথমে আমাদের চ্যানেলে জয়েন করুন!</b>\n\nজয়েন করার পর নিচের <b>Try Again</b> বাটনে ক্লিক করুন।",
        parse_mode: "HTML",
        reply_markup: getForceJoinKeyboard(settings)
      });
      return;
    }

    const welcomeText =
      `👋 <b>স্বাগতম, ${escapeHtml(msg.from.first_name || "বন্ধু")}!</b>\n\n` +
      `যেকোনো <b>YouTube ভিডিও, Shorts, Live বা Channel</b> লিংক এখানে পাঠান। আমি সাথে সাথে:\n` +
      `• 🖼 <b>4K / HD, HQ ও Medium</b> থাম্বনেইল\n` +
      `• 📝 <b>কপি-রেডি পোস্ট ক্যাপশন</b>\n` +
      `• 🏷 <b>ভিডিওর Hashtags, Tags ও Description</b>\n` +
      `• 🎨 <b>যেকোনো চ্যানেলের Logo ও Banner</b> দিয়ে দেব!\n\n` +
      `💡 <i>টিপস: যেকোনো চ্যাটে বটের ইউজারনেম লিখে পাশে YouTube লিংক দিলেও (Inline Mode) কাজ করবে!</i>`;

    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: welcomeText,
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          [
            {
              text: "⚡ Try Inline Mode",
              switch_inline_query_current_chat: "https://youtu.be/dQw4w9WgXcQ",
              style: "primary"
            }
          ]
        ]
      }
    });
    return;
  }

  // /admin command
  if (text === "/admin") {
    if (!isAdmin) {
      await tg(env, "sendMessage", {
        chat_id: chatId,
        text: "⛔ এই কমান্ডটি শুধুমাত্র বট অ্যাডমিনের জন্য।"
      });
      return;
    }
    await env.BOT_KV.delete(`state:${userId}`);
    await sendAdminPanel(env, chatId, settings);
    return;
  }

  // 1. Check if message contains a YouTube Video link
  const videoId = extractYouTubeId(text);
  if (videoId) {
    const joined = await checkForceJoin(env, userId, settings);
    if (!joined) {
      await tg(env, "sendMessage", {
        chat_id: chatId,
        text: "⚠️ <b>থাম্বনেইল ও ভিডিও তথ্য পেতে প্রথমে আমাদের চ্যানেলে জয়েন করুন!</b>\n\nজয়েন করে নিচের <b>Try Again</b> বাটনে চাপ দিন।",
        parse_mode: "HTML",
        reply_markup: getForceJoinKeyboard(settings, `v_${videoId}`)
      });
      return;
    }

    await processAndSendVideo(env, chatId, videoId, settings);
    return;
  }

  // 2. Check if message contains a YouTube Channel link
  const channelUrl = extractYouTubeChannelUrl(text);
  if (channelUrl) {
    const joined = await checkForceJoin(env, userId, settings);
    if (!joined) {
      await tg(env, "sendMessage", {
        chat_id: chatId,
        text: "⚠️ <b>চ্যানেলের Logo ও Banner পেতে প্রথমে আমাদের চ্যানেলে জয়েন করুন!</b>\n\nজয়েন করে নিচের <b>Try Again</b> বাটনে চাপ দিন।",
        parse_mode: "HTML",
        reply_markup: getForceJoinKeyboard(settings, "start")
      });
      return;
    }

    await processAndSendChannel(env, chatId, channelUrl, settings);
    return;
  }

  // Fallback for unknown text
  await tg(env, "sendMessage", {
    chat_id: chatId,
    text:
      "🔗 অনুগ্রহ করে একটি সঠিক <b>YouTube ভিডিও</b> অথবা <b>YouTube চ্যানেল</b> লিংক পাঠান।\n\n" +
      "উদাহরণ:\n• <code>https://youtu.be/...</code>\n• <code>https://youtube.com/@MrBeast</code>",
    parse_mode: "HTML"
  });
}

async function processAndSendVideo(env, chatId, videoId, settings) {
  const waitMsg = await tg(env, "sendMessage", {
    chat_id: chatId,
    text: "⏳ থাম্বনেইল ও ভিডিওর তথ্য আনা হচ্ছে..."
  });

  const info = await fetchYouTubeInfo(videoId);
  const caption = buildVideoCaption(info, settings);
  const keyboard = getThumbnailKeyboard(videoId);

  const maxThumb = `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`;
  const hqThumb = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

  let photoRes = await tg(env, "sendPhoto", {
    chat_id: chatId,
    photo: maxThumb,
    caption: caption,
    parse_mode: "HTML",
    reply_markup: keyboard
  });

  if (!photoRes.ok) {
    photoRes = await tg(env, "sendPhoto", {
      chat_id: chatId,
      photo: hqThumb,
      caption: caption,
      parse_mode: "HTML",
      reply_markup: keyboard
    });
  }

  if (waitMsg?.result?.message_id) {
    await tg(env, "deleteMessage", {
      chat_id: chatId,
      message_id: waitMsg.result.message_id
    });
  }
}

async function processAndSendChannel(env, chatId, channelUrl, settings) {
  const waitMsg = await tg(env, "sendMessage", {
    chat_id: chatId,
    text: "⏳ চ্যানেলের Logo ও Banner খোঁজা হচ্ছে..."
  });

  const ch = await fetchChannelBranding(channelUrl);

  if (waitMsg?.result?.message_id) {
    await tg(env, "deleteMessage", {
      chat_id: chatId,
      message_id: waitMsg.result.message_id
    });
  }

  if (!ch) {
    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: "❌ দুঃখিত, এই চ্যানেলের Logo বা Banner খুঁজে পাওয়া যায়নি। লিংকটি সঠিক কিনা যাচাই করুন।"
    });
    return;
  }

  const footerStr =
    settings.footerEnabled && settings.footerText ? `\n\n${escapeHtml(settings.footerText)}` : "";

  const buttons = [];
  if (ch.logoUrl) {
    buttons.push([{ text: "🖼 Download HD Logo", url: ch.logoUrl, style: "primary" }]);
  }
  if (ch.bannerUrl) {
    buttons.push([{ text: "🎨 Download HD Banner", url: ch.bannerUrl, style: "success" }]);
  }

  if (ch.logoUrl) {
    await tg(env, "sendPhoto", {
      chat_id: chatId,
      photo: ch.logoUrl,
      caption:
        `📺 <b>Channel:</b> ${escapeHtml(ch.name)}\n` +
        `🔗 <a href="${escapeHtml(ch.channelUrl)}">Open YouTube Channel</a>\n` +
        `✅ নিচের বাটন থেকে <b>HD Logo</b> ও <b>Banner</b> সরাসরি সেভ করুন:${footerStr}`,
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: buttons }
    });
  }

  if (ch.bannerUrl) {
    await tg(env, "sendPhoto", {
      chat_id: chatId,
      photo: ch.bannerUrl,
      caption: `🎨 <b>${escapeHtml(ch.name)}</b> — Channel Cover Banner${footerStr}`,
      parse_mode: "HTML"
    });
  }
}

// -------------------- Callback Query Handler --------------------
async function handleCallback(cb, env) {
  const chatId = cb.message.chat.id;
  const messageId = cb.message.message_id;
  const userId = cb.from.id;
  const data = cb.data || "";
  const isAdmin = String(userId) === String(env.ADMIN_ID);
  const settings = await getSettings(env);

  // 1. Force Join Verify Button
  if (data.startsWith("verify:")) {
    const payload = data.split(":")[1];
    const joined = await checkForceJoin(env, userId, settings);
    if (!joined) {
      await tg(env, "answerCallbackQuery", {
        callback_query_id: cb.id,
        text: "❌ আপনি এখনো চ্যানেলে জয়েন করেননি! আগে Join Channel-এ ক্লিক করুন।",
        show_alert: true
      });
      return;
    }

    await tg(env, "answerCallbackQuery", {
      callback_query_id: cb.id,
      text: "✅ ভেরিফিকেশন সফল হয়েছে!"
    });
    await tg(env, "deleteMessage", { chat_id: chatId, message_id: messageId });

    if (payload && payload.startsWith("v_")) {
      const videoId = payload.slice(2);
      await processAndSendVideo(env, chatId, videoId, settings);
    } else {
      await tg(env, "sendMessage", {
        chat_id: chatId,
        text: "✅ ধন্যবাদ! এখন যেকোনো YouTube ভিডিও বা চ্যানেল লিংক পাঠান।"
      });
    }
    return;
  }

  // 2. Quality Thumbnail Switcher
  if (data.startsWith("q:")) {
    const [, quality, videoId] = data.split(":");
    const qualityLabels = {
      maxresdefault: "4K / Full HD (1280x720+)",
      sddefault: "HQ / SD (640x480)",
      hqdefault: "Medium Quality (480x360)"
    };
    const thumbUrl = `https://i.ytimg.com/vi/${videoId}/${quality}.jpg`;

    await tg(env, "answerCallbackQuery", {
      callback_query_id: cb.id,
      text: `🖼 ${qualityLabels[quality] || quality} পাঠানো হচ্ছে...`
    });

    const sent = await tg(env, "sendDocument", {
      chat_id: chatId,
      document: thumbUrl,
      caption: `🖼 <b>Quality:</b> ${qualityLabels[quality] || quality}\n🆔 <code>${videoId}</code>${
        settings.footerEnabled && settings.footerText ? `\n\n${escapeHtml(settings.footerText)}` : ""
      }`,
      parse_mode: "HTML"
    });

    if (!sent.ok) {
      await tg(env, "sendMessage", {
        chat_id: chatId,
        text: `⚠️ এই ভিডিওটির জন্য <b>${qualityLabels[quality]}</b> ফাইলটি YouTube-এ নেই। নিচের বাটন থেকে অন্য কোয়ালিটি ট্রাই করুন।`,
        parse_mode: "HTML"
      });
    }
    return;
  }

  // 3. Hashtags, Tags & Description Extractor
  if (data.startsWith("meta:")) {
    const videoId = data.split(":")[1];
    await tg(env, "answerCallbackQuery", {
      callback_query_id: cb.id,
      text: "🏷 হ্যাশট্যাগ, ট্যাগ ও ডেসক্রিপশন আনা হচ্ছে..."
    });

    const info = await fetchYouTubeInfo(videoId);

    const hashtagsStr =
      info.hashtags && info.hashtags.length > 0
        ? info.hashtags.join(" ")
        : "এই ভিডিওতে কোনো #hashtag পাওয়া যায়নি।";

    const tagsStr =
      info.tags && info.tags.length > 0
        ? info.tags.slice(0, 35).join(", ")
        : "এই ভিডিওতে কোনো পাবলিক ট্যাগ পাওয়া যায়নি।";

    let descStr = info.description
      ? info.description.slice(0, 1000) + (info.description.length > 1000 ? "..." : "")
      : "কোনো ডেসক্রিপশন পাওয়া যায়নি।";

    let metaMsg =
      `#️⃣ <b>Hashtags (ট্যাপ করে কপি করুন):</b>\n` +
      `<code>${escapeHtml(hashtagsStr)}</code>\n\n` +
      `🏷 <b>Video Tags (ট্যাপ করে কপি করুন):</b>\n` +
      `<code>${escapeHtml(tagsStr)}</code>\n\n` +
      `📄 <b>Description:</b>\n` +
      `${escapeHtml(descStr)}`;

    if (settings.footerEnabled && settings.footerText) {
      metaMsg += `\n\n${escapeHtml(settings.footerText)}`;
    }

    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: metaMsg,
      parse_mode: "HTML"
    });
    return;
  }

  // 4. Admin Panel Callbacks
  if (data.startsWith("adm:")) {
    if (!isAdmin) {
      await tg(env, "answerCallbackQuery", {
        callback_query_id: cb.id,
        text: "⛔ অ্যাক্সেস নেই!",
        show_alert: true
      });
      return;
    }

    const action = data.split(":")[1];
    await tg(env, "answerCallbackQuery", { callback_query_id: cb.id });

    if (action === "refresh") {
      await sendAdminPanel(env, chatId, settings, messageId);
    } else if (action === "toggle_fj") {
      if (!settings.forceJoinChat) {
        await tg(env, "sendMessage", {
          chat_id: chatId,
          text: "⚠️ আগে <b>Set Force-Join Channel</b> বাটনে চেপে চ্যানেল সেট করুন!",
          parse_mode: "HTML"
        });
        return;
      }
      settings.forceJoinEnabled = !settings.forceJoinEnabled;
      await saveSettings(env, settings);
      await sendAdminPanel(env, chatId, settings, messageId);
    } else if (action === "set_fj") {
      await env.BOT_KV.put(`state:${userId}`, "WAIT_FJ_CHANNEL");
      await tg(env, "sendMessage", {
        chat_id: chatId,
        text:
          "📢 <b>Force-Join চ্যানেল সেট করুন:</b>\n\n" +
          "আপনার পাবলিক চ্যানেলের <code>@username</code> পাঠান (যেমন: <code>@NOYONVERSE</code>)\n" +
          "অথবা প্রাইভেট চ্যানেল হলে <code>-100xxxxxxxxxx | https://t.me/+inviteLink</code> ফরম্যাটে পাঠান।\n\n" +
          "⚠️ <i>মনে রাখবেন: বটটিকে অবশ্যই ওই চ্যানেলের Admin বানাতে হবে!</i>\n\nবাতিল করতে /admin লিখুন।",
        parse_mode: "HTML"
      });
    } else if (action === "toggle_footer") {
      settings.footerEnabled = !settings.footerEnabled;
      await saveSettings(env, settings);
      await sendAdminPanel(env, chatId, settings, messageId);
    } else if (action === "set_footer") {
      await env.BOT_KV.put(`state:${userId}`, "WAIT_FOOTER_TEXT");
      await tg(env, "sendMessage", {
        chat_id: chatId,
        text:
          "✍️ <b>নতুন ফুটার টেক্সট পাঠান:</b>\n\n" +
          "উদাহরণ: <code>🔥 Powered by @NOYONVERSE</code>\n\nবাতিল করতে /admin লিখুন।",
        parse_mode: "HTML"
      });
    } else if (action === "broadcast") {
      await env.BOT_KV.put(`state:${userId}`, "WAIT_BROADCAST");
      await tg(env, "sendMessage", {
        chat_id: chatId,
        text:
          "📣 <b>Broadcast মেসেজ বা ফটো পাঠান:</b>\n\n" +
          "• শুধু টেক্সট পাঠাতে চাইলে মেসেজ লিখুন।\n" +
          "• <b>ফটোসহ Broadcast</b> পাঠাতে চাইলে একটি ছবি সিলেক্ট করে নিচে ক্যাপশন লিখে পাঠান।\n\nবাতিল করতে /admin লিখুন।",
        parse_mode: "HTML"
      });
    }
  }
}

// -------------------- Admin Panel UI & State Handler --------------------
async function sendAdminPanel(env, chatId, settings, editMessageId = null) {
  const totalUsers = (await env.BOT_KV.get("user_count")) || "0";
  const fjStatus = settings.forceJoinEnabled ? "🟢 ON" : "🔴 OFF";
  const fjChannel = settings.forceJoinChat || "সেট করা নেই";
  const footerStatus = settings.footerEnabled ? "🟢 ON" : "🔴 OFF";
  const footerPreview = settings.footerText || "নেই";

  const panelText =
    `🛠 <b>Admin Control Panel (v2.0)</b>\n\n` +
    `👥 <b>মোট ইউজার:</b> <code>${totalUsers}</code> জন\n` +
    `📢 <b>Force-Join:</b> ${fjStatus} (<code>${escapeHtml(fjChannel)}</code>)\n` +
    `🏷 <b>Custom Footer:</b> ${footerStatus}\n` +
    `📝 <b>বর্তমান ফুটার:</b> <code>${escapeHtml(footerPreview)}</code>`;

  const keyboard = {
    inline_keyboard: [
      [
        {
          text: settings.forceJoinEnabled ? "🔴 Force-Join OFF করুন" : "🟢 Force-Join ON করুন",
          callback_data: "adm:toggle_fj",
          style: settings.forceJoinEnabled ? "danger" : "success"
        }
      ],
      [
        {
          text: "📢 Set Force-Join Channel",
          callback_data: "adm:set_fj",
          style: "primary"
        }
      ],
      [
        {
          text: settings.footerEnabled ? "🔴 Footer OFF করুন" : "🟢 Footer ON করুন",
          callback_data: "adm:toggle_footer",
          style: settings.footerEnabled ? "danger" : "success"
        },
        {
          text: "✍️ Edit Footer",
          callback_data: "adm:set_footer",
          style: "primary"
        }
      ],
      [
        {
          text: "📣 Broadcast (Text / Photo)",
          callback_data: "adm:broadcast",
          style: "primary"
        },
        {
          text: "🔄 Refresh",
          callback_data: "adm:refresh",
          style: "success"
        }
      ]
    ]
  };

  if (editMessageId) {
    await tg(env, "editMessageText", {
      chat_id: chatId,
      message_id: editMessageId,
      text: panelText,
      parse_mode: "HTML",
      reply_markup: keyboard
    });
  } else {
    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: panelText,
      parse_mode: "HTML",
      reply_markup: keyboard
    });
  }
}

async function handleAdminStateInput(env, chatId, userId, msg, state, settings) {
  await env.BOT_KV.delete(`state:${userId}`);
  const text = (msg.text || msg.caption || "").trim();

  if (state === "WAIT_FJ_CHANNEL") {
    if (!text) return;
    if (text.includes("|")) {
      const [idPart, linkPart] = text.split("|").map((s) => s.trim());
      settings.forceJoinChat = idPart;
      settings.forceJoinLink = linkPart;
    } else {
      settings.forceJoinChat = text.startsWith("@") ? text : `@${text}`;
      settings.forceJoinLink = `https://t.me/${settings.forceJoinChat.slice(1)}`;
    }
    settings.forceJoinEnabled = true;
    await saveSettings(env, settings);

    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: `✅ Force-Join চ্যানেল সেট ও চালু হয়েছে: <code>${escapeHtml(settings.forceJoinChat)}</code>`,
      parse_mode: "HTML"
    });
    await sendAdminPanel(env, chatId, settings);
    return;
  }

  if (state === "WAIT_FOOTER_TEXT") {
    if (!text) return;
    settings.footerText = text;
    settings.footerEnabled = true;
    await saveSettings(env, settings);

    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: `✅ নতুন ফুটার সেট হয়েছে:\n<code>${escapeHtml(text)}</code>`,
      parse_mode: "HTML"
    });
    await sendAdminPanel(env, chatId, settings);
    return;
  }

  if (state === "WAIT_BROADCAST") {
    const userIds = await getAllUserIds(env);
    const hasPhoto = Array.isArray(msg.photo) && msg.photo.length > 0;
    const photoFileId = hasPhoto ? msg.photo[msg.photo.length - 1].file_id : null;

    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: `⏳ মোট <b>${userIds.length}</b> জন ইউজারের কাছে ${
        hasPhoto ? "ফটোসহ " : ""
      }Broadcast পাঠানো শুরু হয়েছে...`,
      parse_mode: "HTML"
    });

    let success = 0;
    let failed = 0;
    for (const uid of userIds) {
      let res;
      if (hasPhoto) {
        res = await tg(env, "sendPhoto", {
          chat_id: uid,
          photo: photoFileId,
          caption: text,
          parse_mode: "HTML"
        });
      } else {
        res = await tg(env, "sendMessage", {
          chat_id: uid,
          text: text,
          parse_mode: "HTML"
        });
      }
      if (res.ok) success++;
      else failed++;
    }

    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: `✅ <b>Broadcast সম্পন্ন হয়েছে!</b>\n\n🟢 সফল: <b>${success}</b>\n🔴 ব্যর্থ (ব্লকড): <b>${failed}</b>`,
      parse_mode: "HTML"
    });
  }
}
