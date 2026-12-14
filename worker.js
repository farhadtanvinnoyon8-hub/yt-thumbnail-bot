// ============================================================
// YouTube Thumbnail & Video Info Bot (Cloudflare Workers + KV)
// Features:
// 1. Auto Video ID extraction (Normal, Shorts, Live, Embed, youtu.be)
// 2. Instant Thumbnail Photo + Colored Inline Buttons (primary, success, danger)
// 3. 4 Quality Options: 4K/HD, HQ, Medium, Direct Link
// 4. Ready-to-copy Caption + Tags & Description Extractor
// 5. Dynamic Force-Join Channel (Set/Toggle/Remove inside Bot)
// 6. Dynamic Custom Channel Footer (Set/Toggle inside Bot)
// 7. Admin Panel (/admin): Total Users, Broadcast, Force-Join, Footer
// ============================================================

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // 1. Webhook Setup Endpoint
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
          allowed_updates: ["message", "callback_query"]
        })
      });
      const tgData = await tgRes.json();
      return new Response(JSON.stringify({ webhookUrl, telegram: tgData }, null, 2), {
        headers: { "Content-Type": "application/json" }
      });
    }

    // 2. Health Check
    if (url.pathname === "/" && request.method === "GET") {
      return new Response("✅ YouTube Thumbnail & Video Info Bot is running 24/7!", { status: 200 });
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

function getForceJoinKeyboard(settings, pendingVideoId = "") {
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
      callback_data: pendingVideoId ? `verify:${pendingVideoId}` : "verify:start",
      style: "success"
    }
  ]);
  return { inline_keyboard: rows };
}

// -------------------- YouTube Extractors --------------------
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
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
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

  return { videoId, watchUrl, title, author, authorUrl, description, tags };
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
          text: "🏷 Tags & Description",
          callback_data: `meta:${videoId}`,
          style: "danger"
        }
      ]
    ]
  };
}

// -------------------- Main Update Router --------------------
async function handleUpdate(update, env) {
  if (update.message) {
    await handleMessage(update.message, env);
  } else if (update.callback_query) {
    await handleCallback(update.callback_query, env);
  }
}

async function handleMessage(msg, env) {
  const chatId = msg.chat.id;
  const userId = msg.from?.id;
  const text = (msg.text || "").trim();
  const isAdmin = String(userId) === String(env.ADMIN_ID);

  await registerUser(env, msg.from);
  const settings = await getSettings(env);

  if (isAdmin && text && !text.startsWith("/")) {
    const adminState = await env.BOT_KV.get(`state:${userId}`);
    if (adminState) {
      await handleAdminStateInput(env, chatId, userId, text, adminState, settings);
      return;
    }
  }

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
      `যেকোনো <b>YouTube ভিডিও, Shorts বা Live</b> লিংক এখানে পাঠান। আমি সাথে সাথে:\n` +
      `• 🖼 <b>4K / HD, HQ ও Medium</b> থাম্বনেইল\n` +
      `• 📝 <b>কপি-রেডি পোস্ট ক্যাপশন</b>\n` +
      `• 🏷 <b>ভিডিওর গোপন Tags ও Description</b> দিয়ে দেব!\n\n` +
      `👇 শুরু করতে এখনই একটি YouTube লিংক পেস্ট করুন:`;

    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: welcomeText,
      parse_mode: "HTML"
    });
    return;
  }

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

  const videoId = extractYouTubeId(text);
  if (videoId) {
    const joined = await checkForceJoin(env, userId, settings);
    if (!joined) {
      await tg(env, "sendMessage", {
        chat_id: chatId,
        text: "⚠️ <b>থাম্বনেইল ও ভিডিও তথ্য পেতে প্রথমে আমাদের চ্যানেলে জয়েন করুন!</b>\n\nজয়েন করে নিচের <b>Try Again</b> বাটনে চাপ দিন।",
        parse_mode: "HTML",
        reply_markup: getForceJoinKeyboard(settings, videoId)
      });
      return;
    }

    await processAndSendVideo(env, chatId, videoId, settings);
    return;
  }

  await tg(env, "sendMessage", {
    chat_id: chatId,
    text: "🔗 অনুগ্রহ করে একটি সঠিক <b>YouTube লিংক</b> পাঠান (যেমন: <code>https://youtu.be/...</code> বা Shorts লিংক)।",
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

// -------------------- Callback Query Handler --------------------
async function handleCallback(cb, env) {
  const chatId = cb.message.chat.id;
  const messageId = cb.message.message_id;
  const userId = cb.from.id;
  const data = cb.data || "";
  const isAdmin = String(userId) === String(env.ADMIN_ID);
  const settings = await getSettings(env);

  if (data.startsWith("verify:")) {
    const pendingVideoId = data.split(":")[1];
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

    if (pendingVideoId && pendingVideoId !== "start") {
      await processAndSendVideo(env, chatId, pendingVideoId, settings);
    } else {
      await tg(env, "sendMessage", {
        chat_id: chatId,
        text: "✅ ধন্যবাদ! এখন যেকোনো YouTube লিংক পাঠান।"
      });
    }
    return;
  }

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

  if (data.startsWith("meta:")) {
    const videoId = data.split(":")[1];
    await tg(env, "answerCallbackQuery", {
      callback_query_id: cb.id,
      text: "🏷 ট্যাগ ও ডেসক্রিপশন আনা হচ্ছে..."
    });

    const info = await fetchYouTubeInfo(videoId);
    const tagsStr =
      info.tags && info.tags.length > 0
        ? info.tags.slice(0, 35).join(", ")
        : "এই ভিডিওতে কোনো পাবলিক ট্যাগ পাওয়া যায়নি।";

    let descStr = info.description
      ? info.description.slice(0, 1200) + (info.description.length > 1200 ? "..." : "")
      : "কোনো ডেসক্রিপশন পাওয়া যায়নি।";

    let metaMsg =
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
          "📣 <b>Broadcast মেসেজ পাঠান:</b>\n\n" +
          "আপনি যে মেসেজটি সব ইউজারকে পাঠাতে চান তা এখন লিখুন (HTML ফরম্যাট সাপোর্ট করে)।\n\nবাতিল করতে /admin লিখুন।",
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
    `🛠 <b>Admin Control Panel</b>\n\n` +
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
          text: "📣 Send Broadcast",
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

async function handleAdminStateInput(env, chatId, userId, text, state, settings) {
  await env.BOT_KV.delete(`state:${userId}`);

  if (state === "WAIT_FJ_CHANNEL") {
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
    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: `⏳ মোট <b>${userIds.length}</b> জন ইউজারের কাছে Broadcast পাঠানো শুরু হয়েছে...`,
      parse_mode: "HTML"
    });

    let success = 0;
    let failed = 0;
    for (const uid of userIds) {
      const res = await tg(env, "sendMessage", {
        chat_id: uid,
        text: text,
        parse_mode: "HTML"
      });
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
