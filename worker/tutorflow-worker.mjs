const PROJECT_ID = "turtorflow";
const C = {
  green: "#176B53",
  deep: "#155542",
  mint: "#EAF4ED",
  cream: "#FFFCF8",
  white: "#FFFFFF",
  dark: "#273B45",
  muted: "#687889",
  line: "#E5ECE7"
};
const MAX_DAYS = 12;
const MAX_TIMES_PER_DAY = 4;
const BINDING_TTL = 600;
const MONTHLY_CONFIRM_TTL = 14 * 24 * 60 * 60;
const MONTHLY_FLOW_ID = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const MONTHLY_CONFIRM_ACTION = new RegExp(
  "^tf-monthly:(" + MONTHLY_FLOW_ID + "):(times-ok|fees-ok|changes):([A-Za-z0-9+/]{43}=)$"
);
const PRICES = {
  junior: {
    title: "國中",
    subtitle: "數學・自然",
    onsite: [700, 650],
    online: [600, 500]
  },
  elementary: {
    title: "國小",
    subtitle: "全科輔導",
    onsite: [600, 550],
    online: [500, 400]
  }
};
// ========================================
// Worker 入口
// ========================================
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/admin/monthly") {
      if (request.method !== "GET") {
        return new Response("Method Not Allowed", {status: 405, headers: {Allow: "GET"}});
      }
      return monthlyAdminPage();
    }
    if (["/admin/monthly-students", "/admin/monthly-preview", "/admin/monthly-send",
      "/admin/monthly-history"].includes(url.pathname)) {
      return handleMonthlyAdmin(request, env, url.pathname);
    }
    if (["/admin/lesson-preview", "/admin/lesson-send"].includes(url.pathname)) {
      return handleLessonAdmin(request, env, url.pathname, (env.ICON_BASE_URL || url.origin).replace(/\/+$/, ""));
    }
    if (url.pathname === "/admin/student-lookup") {
      return handleStudentLookup(request, env);
    }
    if (url.pathname === "/admin/parent-richmenu") {
      return request.method === "GET" ? parentRichMenuPage() : new Response("Method Not Allowed",{status:405});
    }
    if (["/admin/parent-richmenu/setup", "/admin/parent-richmenu/sync"].includes(url.pathname)) {
      return parentRichMenuAdmin(request,env,url.pathname);
    }
    if (url.pathname === "/admin/teacher") return teacherPage(request, env);
    if (url.pathname === "/admin/teacher-link") return teacherLinkAdmin(request, env);
    const iconMatch = url.pathname.match(
      /^\/icons\/(teacher|price|calendar|policy|home|laptop|binding|book)\.png$/
    );
    if (iconMatch) {
      return new Response(iconPNG(iconMatch[1]), {
        headers: {
          "Content-Type": "image/png",
          "Cache-Control": "public, max-age=86400"
        }
      });
    }
    if (request.method === "GET") {
      return new Response("TutorFlow is online");
    }
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", {
        status: 405
      });
    }
    if (
      !env.LINE_CHANNEL_SECRET ||
      !env.LINE_CHANNEL_ACCESS_TOKEN
    ) {
      return new Response("Missing LINE secrets", {
        status: 500
      });
    }
    const body = await request.text();
    const verified = await validSignature(
      body,
      request.headers.get("x-line-signature"),
      env.LINE_CHANNEL_SECRET
    );
    if (!verified) {
      return new Response("Forbidden", {
        status: 403
      });
    }
    let payload;
    try {
      payload = JSON.parse(body);
    } catch {
      return new Response("Invalid JSON", {
        status: 400
      });
    }
    const base = (
      env.ICON_BASE_URL || url.origin
    ).replace(/\/+$/, "");
    ctx.waitUntil(
      processEvents(payload.events || [], env, base)
    );
    return new Response("OK");
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(sendTomorrowReminders(env));
  }
};
// ========================================
// Webhook 事件處理
// ========================================
async function processEvents(events, env, base) {
  for (const event of events) {
    try {
      await handleEvent(event, env, base);
    } catch (error) {
      console.error(
        "Event processing failed:",
        error?.name || "Error"
      );
    }
  }
}
async function validSignature(body, signature, secret) {
  if (!signature) return false;
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      {
        name: "HMAC",
        hash: "SHA-256"
      },
      false,
      ["verify"]
    );
    return await crypto.subtle.verify(
      "HMAC",
      key,
      Uint8Array.from(
        atob(signature),
        c => c.charCodeAt(0)
      ),
      new TextEncoder().encode(body)
    );
  } catch {
    return false;
  }
}
// 已綁定家長使用底部專屬 Rich Menu，不再顯示新家長 Quick Reply。
// 這裡只判斷選單外觀；涉及學生課表等資料仍由原本的完整驗證保護。
async function hasActiveParentMenuBinding(env, userId) {
  if (!env.MONTHLY_BINDINGS || !userId) return false;
  try {
    const record=await env.MONTHLY_BINDINGS.get(parentKey(env,userId),'json');
    for(const binding of parentBindingEntries(record)) {
      if(binding.teacherUid!==teacherUid(env) || binding.lineUserId!==userId) continue;
      const reverse=await env.MONTHLY_BINDINGS.get(studentKey(env,binding.studentId),'json');
      if(!sameMonthlyBinding(binding,reverse)) continue;
      const identity=JSON.stringify([binding.teacherUid,binding.studentId,binding.lineUserId,binding.bindingId??binding.boundAt]);
      if(!await env.MONTHLY_BINDINGS.get('monthly:binding-inactive:'+monthlyHex(await monthlyDigest(identity)))) return true;
    }
    return false;
  } catch(error) { console.error('Parent menu binding lookup failed',error?.name||'Error');return false; }
}
async function parentAwareMenuReply(event, env, base) {
  if (await hasActiveParentMenuBinding(env, getUserId(event))) {
    return reply(env, event.replyToken, {
      type: "text",
      text: "請使用下方的家長服務選單，查看課表或上課須知。"
    });
  }
  return reply(env, event.replyToken, menuMessage(base));
}
async function handleEvent(event, env, base) {
  if (!event.replyToken) return;
  if (event.mode === "standby") return;
  if (await handleTeacher(event, env, base)) return;
  if (event.type === "postback") {
    const data = event.postback?.data || "";
    if (data.startsWith("tf-monthly:")) {
      if (event.webhookEventId && env.MONTHLY_BINDINGS) {
        const eventKey = "monthly:webhook-event:" + event.webhookEventId;
        if (await env.MONTHLY_BINDINGS.get(eventKey)) return;
        // KV is eventually consistent; retry keys and stage flags also protect push messages.
        await env.MONTHLY_BINDINGS.put(eventKey, "1", {expirationTtl: 24 * 60 * 60});
      }
      await handleMonthlyConfirmation(event, env, data);
      return;
    }
    // 只接受帶有有效版本的課表卡片。舊版無版本的按鈕直接忽略。
    if (data.startsWith("parent_schedule:")) {
      const match = data.match(/^parent_schedule:(\d{4}-(?:0[1-9]|1[0-2])):v:([0-9a-f-]{36})$/);
      if (match) await handleParentSchedule(event, env, match[1], match[2]);
      return;
    }
    switch (data) {
      case "menu_open":
        await parentAwareMenuReply(event, env, base);
        return;
      case "menu_experience":
        await reply(
          env,
          event.replyToken,
          experienceFlex(base)
        );
        return;
      case "menu_price":
        await reply(
          env,
          event.replyToken,
          priceFlex(base)
        );
        return;
      case "menu_availability":
        await handleAvailability(
          event,
          env,
          base
        );
        return;
      case "parent_schedule":
        await handleParentSchedule(event,env,parentScheduleMonth());
        return;
      case "menu_policy": {
        const policy = policyFlex(base);
        if (await hasActiveParentMenuBinding(env, getUserId(event))) {
          delete policy.quickReply;
        }
        await reply(env, event.replyToken, policy);
        return;
      }
      case "bind_monthly_student":
        await startMonthlyBinding(
          event,
          env,
          base
        );
        return;
      case "cancel_monthly_binding":
        await cancelMonthlyBinding(
          event,
          env,
          base
        );
        return;
      default:
        return;
    }
  }
  if (
    event.type === "message" &&
    event.message?.type === "text"
  ) {
    // 真正的家長訊息：讓 LINE OA Manager 能看到確認內容。
    // 綁定到既有月結 flow，並由原本的簽章／身分／資料版本檢查完成流程。
    const confirmText = event.message.text.trim();
    if (/^(?:已確認(?:課表|金額)|需要調整課表)(?:[ ｜|]\S+(?: \d{4}-\d{2})?)?$/.test(confirmText)) {
      await handleMonthlyVisibleText(event, env, confirmText);
      return;
    }
    const handled = await handleBindingText(
      event,
      env,
      base
    );
    if (handled) return;
    const text = event.message.text.trim();
    if (text === "學生綁定") {
      await handleParentBindingManagement(event, env);
      return;
    }
    if (
      text === "選單" ||
      text === "查看選單"
    ) {
      await parentAwareMenuReply(event, env, base);
    }
    // 其他一般文字不自動回覆。
    // 保留給老師真人處理。
  }
}
// ========================================
// LINE Reply API
// ========================================
async function reply(env, replyToken, messages) {
  const list = Array.isArray(messages)
    ? messages
    : [messages];
  const response = await fetch(
    "https://api.line.me/v2/bot/message/reply",
    {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " + env.LINE_CHANNEL_ACCESS_TOKEN,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        replyToken,
        messages: list
      })
    }
  );
  if (!response.ok) {
    console.error(
      "LINE Reply API failed:",
      response.status
    );
    throw new Error("LINE reply failed");
  }
}
// ========================================
// LINE Push API
// ========================================
async function pushMessage(env, userId, messages, retryKey) {
  const list = Array.isArray(messages)
    ? messages
    : [messages];
  const response = await fetch(
    "https://api.line.me/v2/bot/message/push",
    {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " + env.LINE_CHANNEL_ACCESS_TOKEN,
        "Content-Type": "application/json",
        "X-Line-Retry-Key": retryKey
      },
      body: JSON.stringify({
        to: userId,
        messages: list
      }),
      redirect: "manual"
    }
  );
  if (response.status === 409 && response.headers.get("x-line-accepted-request-id")) return true;
  if (!response.ok) throw Object.assign(new Error("LINE Push HTTP " + response.status), {
    code: "line-push-failed", upstreamStatus: response.status
  });
  return false;
}
// ========================================
// Quick Reply 五顆按鈕
// ========================================
function quickReply(base) {
  const buttons = [
    [
      "教學經驗",
      "menu_experience",
      "teacher"
    ],
    [
      "課程費用",
      "menu_price",
      "price"
    ],
    [
      "詢問時段",
      "menu_availability",
      "calendar"
    ],
    [
      "上課須知",
      "menu_policy",
      "policy"
    ],
    [
      "家長綁定",
      "bind_monthly_student",
      "binding"
    ]
  ];
  return {
    items: buttons.map(
      ([label, data, name]) => ({
        type: "action",
        imageUrl:
          `${base}/icons/${name}.png`,
        action: {
          type: "postback",
          label,
          data
        }
      })
    )
  };
}
function menuMessage(base) {
  return {
    type: "text",
    text: "您好！請選擇您想查看的資訊。",
    quickReply: quickReply(base)
  };
}
function textMessage(text, base) {
  return {
    type: "text",
    text,
    quickReply: quickReply(base)
  };
}
function bindingInputMessage(text) {
  return {
    type: "text",
    text,
    quickReply: {
      items: [
        {
          type: "action",
          action: {
            type: "postback",
            label: "取消操作",
            data: "cancel_monthly_binding"
          }
        }
      ]
    }
  };
}
// ========================================
// Flex Message 共用元件
// ========================================
function t(text, options = {}) {
  return {
    type: "text",
    text: String(text),
    size: "sm",
    color: C.dark,
    wrap: true,
    ...options
  };
}
function b(contents, options = {}) {
  return {
    type: "box",
    layout: "vertical",
    contents,
    ...options
  };
}
function r(contents, options = {}) {
  return {
    type: "box",
    layout: "horizontal",
    alignItems: "center",
    contents,
    ...options
  };
}
function sep(margin = "md") {
  return {
    type: "separator",
    color: C.line,
    margin
  };
}
function icon(base, name, size = "32px") {
  return {
    type: "image",
    url: `${base}/icons/${name}.png`,
    size,
    aspectRatio: "1:1",
    aspectMode: "fit",
    flex: 0
  };
}
function heading(base, name, title, subtitle) {
  return r(
    [
      icon(base, name),
      b(
        [
          t(title, {
            weight: "bold",
            size: "xl",
            color: C.deep
          }),
          t(subtitle, {
            size: "xs",
            color: C.muted
          })
        ],
        {
          spacing: "xs"
        }
      )
    ],
    {
      spacing: "md"
    }
  );
}
function sectionTitle(title) {
  return t(title, {
    color: C.green,
    weight: "bold",
    size: "md"
  });
}
function bubble(contents) {
  return {
    type: "bubble",
    size: "mega",
    body: b(contents, {
      paddingAll: "20px",
      spacing: "lg",
      backgroundColor: C.cream
    })
  };
}
function flexMessage(altText, contents, base) {
  return {
    type: "flex",
    altText,
    contents,
    quickReply: quickReply(base)
  };
}
function money(amount) {
  return "NT$" +
    Number(amount).toLocaleString("en-US");
}
// ========================================
// 教學經驗
// ========================================
function experienceFlex(base) {
  const content = bubble([
    heading(
      base,
      "teacher",
      "教學經驗",
      "TEACHING EXPERIENCE"
    ),
    sep(),
    sectionTitle("關於老師"),
    t(
      "提供國小及國中一對一家教，依照學生程度、學習需求及個別狀況安排課程。"
    ),
    sectionTitle("教學成果"),
    resultCard(
      "國中數學",
      "20 分 → 70 分"
    ),
    resultCard(
      "國中自然",
      "50 分 → 94 分"
    ),
    resultCard(
      "國小數學",
      "不及格 → 80 分"
    ),
    resultCard(
      "國小全科",
      "班級前六名"
    ),
    sep(),
    t(
      "歡迎與老師討論學生目前的學習狀況及課程需求。",
      {
        color: C.muted,
        size: "xs"
      }
    )
  ]);
  return flexMessage(
    "教學經驗與教學成果",
    content,
    base
  );
}
function resultCard(subject, result) {
  return b(
    [
      t(subject, {
        size: "xs",
        color: C.muted
      }),
      t(result, {
        color: C.green,
        weight: "bold",
        size: "xl"
      })
    ],
    {
      backgroundColor: C.mint,
      cornerRadius: "12px",
      paddingAll: "14px",
      spacing: "sm"
    }
  );
}
// ========================================
// 課程費用
// ========================================
function priceFlex(base) {
  return flexMessage(
    "課程費用與收費方案",
    {
      type: "carousel",
      contents: [
        priceBubble(
          base,
          PRICES.junior
        ),
        priceBubble(
          base,
          PRICES.elementary
        )
      ]
    },
    base
  );
}
function priceBubble(base, plan) {
  return bubble([
    heading(
      base,
      "price",
      plan.title + "課程費用",
      plan.subtitle
    ),
    sep(),
    priceSection(
      base,
      "home",
      "到府教學",
      plan.onsite
    ),
    sep(),
    priceSection(
      base,
      "laptop",
      "線上教學",
      plan.online
    ),
    b(
      [
        sectionTitle("收費說明"),
        t(
          "單堂：依當次上課時數計算，下課後支付。"
        ),
        t(
          "月收：依當月確認課程時數計算，於月初支付。"
        ),
        t(
          "實際費用依雙方確認的課程安排為準。",
          {
            size: "xs",
            color: C.muted
          }
        )
      ],
      {
        spacing: "sm",
        paddingAll: "12px",
        cornerRadius: "12px",
        backgroundColor: C.mint
      }
    )
  ]);
}
function priceSection(base, name, title, prices) {
  return b(
    [
      r(
        [
          icon(base, name, "26px"),
          sectionTitle(title)
        ],
        {
          spacing: "sm"
        }
      ),
      r([
        t("單堂時薪", {
          color: C.muted
        }),
        t(money(prices[0]), {
          align: "end",
          weight: "bold",
          size: "lg"
        })
      ]),
      r([
        t("月收時薪", {
          color: C.muted
        }),
        t(money(prices[1]), {
          align: "end",
          weight: "bold",
          color: C.green,
          size: "lg"
        })
      ])
    ],
    {
      spacing: "md"
    }
  );
}
// ========================================
// 上課須知
// ========================================
function policyFlex(base) {
  return flexMessage(
    "上課須知",
    bubble([
      heading(
        base,
        "policy",
        "上課須知",
        "CLASS POLICY"
      ),
      sep(),
      sectionTitle("請假與補課規範"),
      t("如需請假或調整課程時間，請至少於上課前 24 小時通知老師。"),
      t("月結課程因已提前保留固定時段並享有月結優惠，若未提前 24 小時通知請假，該堂原則上不予退費，仍可協調安排補課。"),
      t("補課須於原訂上課日後 7 日內完成，實際時間由雙方協調確認。"),
      t("無論月結或單堂結算，如遇不可抗力因素，得另行協議處理。"),
      sep(),
      sectionTitle("作業與學習配合"),
      t("請學生按時完成老師指派的回家作業，並於下次上課前準備好，以利課程進行與學習成效。"),
      sep(),
      sectionTitle("遲到與缺席"),
      t(
        "如遇遲到或缺席，請主動聯繫老師，相關課程費用依雙方約定的教學合作規範辦理。"
      ),
      sep(),
      sectionTitle("課程費用"),
      t(
        "單堂課程於下課後支付；月收課程依當月確認時數，於月初支付。"
      ),
      sep(),
      sectionTitle("臨時加課須知"),
      t("未於當月月初結清時一併確認的加課，皆依單堂原價時薪計算，不適用月結優惠。"),
      t("例如：月初已確認並支付 4 堂課費用，若當月臨時新增第 5 堂，該堂將以單堂原價計費，不適用月結優惠。", {size: "sm", color: C.muted}),
      b(
        [
          t(
            "如有特殊狀況，歡迎提前與老師討論。",
            {
              size: "xs",
              color: C.green
            }
          )
        ],
        {
          backgroundColor: C.mint,
          paddingAll: "12px",
          cornerRadius: "10px"
        }
      )
    ]),
    base
  );
}
// ========================================
// Firebase 公開空堂
// ========================================
function firestoreBase(env) {
  const projectId =
    env.FIREBASE_PROJECT_ID || PROJECT_ID;
  return (
    "https://firestore.googleapis.com/v1/projects/" +
    encodeURIComponent(projectId) +
    "/databases/" + encodeURIComponent(env.FIRESTORE_DATABASE_ID || "(default)") +
    "/documents"
  );
}
function teacherUid(env) {
  const uid = env.TUTORFLOW_TEACHER_UID || env.TEACHER_UID;
  if (
    !uid ||
    !/^[A-Za-z0-9_-]{5,128}$/.test(uid)
  ) {
    throw new Error(
      "Missing or invalid teacher UID"
    );
  }
  return uid;
}
function decodeFirestoreValue(value) {
  if (!value) return null;
  if ("stringValue" in value) {
    return value.stringValue;
  }
  if ("integerValue" in value) {
    return Number(value.integerValue);
  }
  if ("doubleValue" in value) {
    return value.doubleValue;
  }
  if ("booleanValue" in value) {
    return value.booleanValue;
  }
  if ("timestampValue" in value) {
    return value.timestampValue;
  }
  if ("nullValue" in value) {
    return null;
  }
  if ("arrayValue" in value) {
    return (
      value.arrayValue.values || []
    ).map(decodeFirestoreValue);
  }
  if ("mapValue" in value) {
    return decodeFirestoreFields(
      value.mapValue.fields || {}
    );
  }
  return null;
}
function decodeFirestoreFields(fields) {
  return Object.fromEntries(
    Object.entries(fields).map(
      ([key, value]) => [
        key,
        decodeFirestoreValue(value)
      ]
    )
  );
}
async function fetchAvailability(env) {
  const uid = teacherUid(env);
  const url =
    firestoreBase(env) +
    "/teachers/" +
    encodeURIComponent(uid) +
    "/public/publicAvailability";
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(
      "Availability read failed: " +
      response.status
    );
  }
  const doc = await response.json();
  const data = decodeFirestoreFields(
    doc.fields || {}
  );
  if (!Array.isArray(data.slots)) {
    return [];
  }
  return data.slots;
}
function taipeiToday() {
  const parts =
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Taipei",
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).formatToParts(new Date());
  const obj = Object.fromEntries(
    parts.map(part => [
      part.type,
      part.value
    ])
  );
  return `${obj.year}-${obj.month}-${obj.day}`;
}
function taipeiTime() {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Taipei",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).format(new Date());
}
function addDays(date, days) {
  const value = new Date(
    date + "T00:00:00Z"
  );
  value.setUTCDate(
    value.getUTCDate() + days
  );
  return value.toISOString().slice(0, 10);
}
function formatDate(date) {
  const weekdays = [
    "日", "一", "二", "三",
    "四", "五", "六"
  ];
  const value = new Date(
    date + "T00:00:00Z"
  );
  return (
    date.slice(5).replace("-", "/") +
    "（" +
    weekdays[value.getUTCDay()] +
    "）"
  );
}
function normalizeSlots(slots) {
  const today = taipeiToday();
  const now = taipeiTime();
  const lastDate = addDays(
    today,
    MAX_DAYS - 1
  );
  const seen = new Set();
  return slots
    .filter(slot => {
      if (!slot || typeof slot !== "object") {
        return false;
      }
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(
          slot.date || ""
        )
      ) return false;
      if (
        !/^([01]\d|2[0-3]):[0-5]\d$/.test(
          slot.start || ""
        )
      ) return false;
      if (
        !/^([01]\d|2[0-3]):[0-5]\d$/.test(
          slot.end || ""
        )
      ) return false;
      if (
        slot.status &&
        slot.status !== "available"
      ) return false;
      if (slot.end <= slot.start) {
        return false;
      }
      if (
        slot.date < today ||
        slot.date > lastDate
      ) return false;
      if (
        slot.date === today &&
        slot.start <= now
      ) return false;
      const key =
        slot.date +
        "_" +
        slot.start +
        "_" +
        slot.end;
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    })
    .sort((a, b) => {
      return (
        a.date.localeCompare(b.date) ||
        a.start.localeCompare(b.start)
      );
    });
}
async function handleAvailability(
  event,
  env,
  base
) {
  try {
    const raw = await fetchAvailability(env);
    const slots = normalizeSlots(raw);
    if (!slots.length) {
      await reply(
        env,
        event.replyToken,
        textMessage(
          "目前暫無可預約時段，歡迎直接與老師聯繫。",
          base
        )
      );
      return;
    }
    await reply(
      env,
      event.replyToken,
      availabilityFlex(
        slots,
        env,
        base
      )
    );
  } catch (error) {
    console.error(
      "Availability error:",
      error?.message
    );
    await reply(
      env,
      event.replyToken,
      textMessage(
        "目前無法取得最新空堂，請稍後再試，或直接與老師聯繫。",
        base
      )
    );
  }
}
function bookingUri(env, slot) {
  const oaId = env.LINE_OA_ID || "";
  const text = [
    "您好，我想詢問以下課程時段：",
    "",
    "日期：" + slot.date,
    "時間：" + slot.start + "–" + slot.end,
    "學生年級：",
    "欲加強科目：",
    "上課地點："
  ].join("\n");
  return (
    "https://line.me/R/oaMessage/" +
    encodeURIComponent(oaId) +
    "/?" +
    encodeURIComponent(text)
  );
}
function availabilityFlex(slots, env, base) {
  const days = new Map();
  for (const slot of slots) {
    if (!days.has(slot.date)) {
      days.set(slot.date, []);
    }
    days.get(slot.date).push(slot);
  }
  const cards = [];
  for (const [date, items] of days) {
    const rows = items
      .slice(0, MAX_TIMES_PER_DAY)
      .map(slot => {
        return b(
          [
            t(
              slot.start + " – " + slot.end,
              {
                color: C.deep,
                weight: "bold",
                align: "center"
              }
            )
          ],
          {
            backgroundColor: C.mint,
            paddingAll: "12px",
            cornerRadius: "10px",
            action: {
              type: "uri",
              label: "詢問此時段",
              uri: bookingUri(env, slot)
            }
          }
        );
      });
    cards.push(
      bubble([
        heading(
          base,
          "calendar",
          formatDate(date),
          "AVAILABLE TIME"
        ),
        sep(),
        ...rows,
        t(
          "點擊時段即可詢問老師，實際預約以老師確認為準。",
          {
            size: "xs",
            color: C.muted
          }
        )
      ])
    );
  }
  return flexMessage(
    "近期可預約課程時段",
    {
      type: "carousel",
      contents: cards.slice(0, 12)
    },
    base
  );
}
// ========================================
// 月結綁定
// ========================================
function bindingReady(env) {
  return Boolean(
    env.MONTHLY_BINDINGS &&
    env.TUTORFLOW_TEACHER_UID &&
    env.FIREBASE_SERVICE_ACCOUNT
  );
}
function stateKey(env, userId) {
  return (
    "monthly:state:" +
    teacherUid(env) +
    ":" +
    userId
  );
}
function parentKey(env, userId) {
  return (
    "monthly:parent:" +
    teacherUid(env) +
    ":" +
    userId
  );
}
function studentKey(env, studentId) {
  return (
    "monthly:student:" +
    teacherUid(env) +
    ":" +
    studentId
  );
}
function validMonthlyBinding(binding, uid) {
  return binding?.status === "active" && binding.teacherUid === uid &&
    typeof binding.studentId === "string" && /^[\w.-]{1,160}$/.test(binding.studentId) &&
    typeof binding.lineUserId === "string" && /^U[0-9a-f]{32}$/i.test(binding.lineUserId) &&
    typeof binding.boundAt === "string";
}
function sameMonthlyBinding(first, second) {
  return validMonthlyBinding(second, first.teacherUid) &&
    first.studentId === second.studentId && first.lineUserId === second.lineUserId &&
    first.boundAt === second.boundAt && first.bindingId === second.bindingId;
}
// 舊資料為單筆 binding；新資料為 {bindings:[...]}，保持向下相容。
function parentBindingEntries(record) {
  if (Array.isArray(record?.bindings)) return record.bindings.filter(item => item && item.status === "active" && typeof item.studentId === "string" && typeof item.lineUserId === "string");
  return record?.studentId && record?.status === 'active' ? [record] : [];
}
async function activeParentBindings(env, userId, record, accessToken, workspace) {
  const matches=[];
  for (const binding of parentBindingEntries(record)) {
    if (binding.lineUserId !== userId || binding.teacherUid !== teacherUid(env)) continue;
    if (!await monthlyBindingIsActive(env,binding,accessToken,workspace)) continue;
    const reverse=await env.MONTHLY_BINDINGS.get(studentKey(env,binding.studentId),'json');
    if (sameMonthlyBinding(binding,reverse) && !matches.some(x=>x.studentId===binding.studentId)) matches.push(binding);
  }
  return matches.slice(0,2);
}
async function parentActiveBindings(env, userId, accessToken, workspace) {
  const record=await env.MONTHLY_BINDINGS.get(parentKey(env,userId),'json');
  return activeParentBindings(env,userId,record,accessToken,workspace);
}
async function readStudentIndexActive(env, studentId, accessToken) {
  const project = env.FIREBASE_PROJECT_ID || PROJECT_ID;
  const database = env.FIRESTORE_DATABASE_ID || "(default)";
  const uid = teacherUid(env);
  const name = "projects/" + project + "/databases/" + database +
    "/documents/teachers/" + uid + "/studentBindingIndex/" + studentId;
  const token = accessToken || await firebaseAccessToken(env);
  const rows = await monthlyFirestorePost(firestoreBase(env) + ":batchGet", token, {
    documents: [name], mask: {fieldPaths: ["active"]}
  }, "Firestore 學生索引");
  const row = rows.find(item => item?.found?.name === name || item?.missing === name);
  if (row?.missing === name) return false;
  const active = row?.found?.fields?.active?.booleanValue;
  if (typeof active !== "boolean") throw new Error("Invalid active field in student index");
  return active;
}
async function loadMonthlyWorkspace(env, accessToken, uid = teacherUid(env)) {
  return loadTutorFlowWorkspace({
    accessToken: accessToken || await firebaseAccessToken(env), teacherUid: uid,
    projectId: env.FIREBASE_PROJECT_ID || PROJECT_ID,
    databaseId: env.FIRESTORE_DATABASE_ID || "(default)"
  });
}
async function monthlyBindingIsActive(env, binding, accessToken, workspace, activeStudentIds = null) {
  if (!validMonthlyBinding(binding, teacherUid(env))) return false;
  const identity = JSON.stringify([binding.teacherUid, binding.studentId, binding.lineUserId,
    binding.bindingId ?? binding.boundAt]);
  const key = "monthly:binding-inactive:" + monthlyHex(await monthlyDigest(identity));
  if (await env.MONTHLY_BINDINGS.get(key)) return false;
  const indexed = activeStudentIds instanceof Set
    ? activeStudentIds.has(binding.studentId)
    : await readStudentIndexActive(env, binding.studentId, accessToken);
  if (indexed) {
    const source = workspace || (await loadMonthlyWorkspace(env, accessToken)).workspace;
    if (source.students.some(student => student.id === binding.studentId)) return true;
  }
  // Do not overwrite either pointer: it may already refer to a new binding.
  await env.MONTHLY_BINDINGS.put(key, JSON.stringify({
    status: "inactive", reason: indexed ? "student-removed-from-workspace" : "student-index-inactive",
    retiredAt: new Date().toISOString()
  }));
  return false;
}
async function activeMonthlyBindingForParent(env, userId, existing, accessToken, workspace) {
  return activeParentBindings(env,userId,existing,accessToken,workspace);
}
function getUserId(event) {
  if (event.source?.type !== "user") {
    return null;
  }
  const id = event.source?.userId;
  return typeof id === "string"
    ? id
    : null;
}
async function startMonthlyBinding(
  event,
  env,
  base
) {
  const userId = getUserId(event);
  if (!userId) {
    await reply(
      env,
      event.replyToken,
      textMessage(
        "請在官方帳號的一對一聊天室使用家長綁定。",
        base
      )
    );
    return;
  }
  if (!bindingReady(env)) {
    await reply(
      env,
      event.replyToken,
      textMessage(
        "家長綁定功能目前尚未開放，請與老師聯繫。",
        base
      )
    );
    return;
  }
  let active=[];
  let needsRebind=false;
  try {
    const existing=await env.MONTHLY_BINDINGS.get(parentKey(env,userId),'json');
    active=await activeMonthlyBindingForParent(env,userId,existing);
    needsRebind=parentBindingEntries(existing).length>0 && active.length===0;
  } catch {
    await reply(env,event.replyToken,textMessage('目前無法核對既有綁定，請稍後再試。',base));return;
  }
  if(active.length>=2) {
    await tryLinkParentRichMenu(env,userId);
    await reply(env,event.replyToken,textMessage('此 LINE 帳號已綁定兩位學生（上限 2 位）。如需更換，請與老師聯繫。',base));return;
  }
  await env.MONTHLY_BINDINGS.put(
    stateKey(env, userId),
    JSON.stringify({
      action: "awaiting_student_name",
      createdAt: Date.now(),
      attempts: 0
    }),
    {
      expirationTtl: BINDING_TTL
    }
  );
  await reply(
    env,
    event.replyToken,
    bindingInputMessage(
      active.length===1
        ? '目前已綁定 1 位學生，請輸入第二位學生姓名（兩個中文字）。'
        : needsRebind
          ? '舊綁定已失效，可以重新綁定。請輸入學生姓名（兩個中文字）。'
          : '家長綁定\n\n同一個 LINE 帳號最多可綁定 2 位學生。\n綁定後可查看各自課表與接收課務通知。\n\n請輸入學生姓名（兩個中文字）。' 
    )
  );
}
// Independent parent binding entry: never show enrollment controls on lesson calendars.
async function handleParentBindingManagement(event, env) {
  const userId=getUserId(event);
  if(!userId || !bindingReady(env)) {
    await reply(env,event.replyToken,{type:'text',text:'學生綁定管理目前無法使用，請與老師聯繫。'});
    return;
  }
  try {
    const token=await firebaseAccessToken(env);
    const {workspace}=await loadMonthlyWorkspace(env,token);
    const entries=await parentBindingForUser(env,userId,token,workspace);
    const students=entries.map((binding,index)=>{
      const student=workspace.students.find(s=>s.id===binding.studentId);
      return student?.name||'已綁定學生 '+(index+1);
    });
    const lines=students.length?students.map((name,i)=>r([
      t(String(i+1).padStart(2,'0'),{size:'xs',color:'#809087',flex:0}),
      t(name,{size:'md',weight:'bold',color:'#253D32',flex:1})
    ],{spacing:'md',margin:'md'})):[t('目前尚未綁定學生。',{size:'sm',color:'#65786C',margin:'md'})];
    const content=[
      t('Nami家教  /  家長服務',{size:'xs',weight:'bold',color:'#39715D'}),
      t('學生綁定管理',{size:'xl',weight:'bold',color:'#253D32',margin:'md'}),
      t('已綁定 '+entries.length+' / 2 位學生',{size:'sm',color:'#65786C',margin:'sm'}),
      {type:'separator',color:'#E5EBE6',margin:'lg'},
      ...lines,
      {type:'separator',color:'#E5EBE6',margin:'lg'},
      ...(entries.length<2?[{type:'button',style:'primary',color:'#39715D',height:'sm',margin:'lg',action:{type:'postback',label:entries.length===0?'綁定學生':'新增第二位學生',data:'bind_monthly_student'}}]:[t('已達兩位學生的綁定上限，如需調整請與老師聯繫。',{size:'sm',color:'#65786C',margin:'lg'})]),
      t('要再次開啟此頁，只要在聊天室輸入「學生綁定」。',{size:'xs',color:'#87938B',margin:'md'})
    ];
    await reply(env,event.replyToken,{type:'flex',altText:'Nami家教｜學生綁定管理',contents:{type:'bubble',size:'mega',body:b(content,{backgroundColor:'#FFFFFF',paddingAll:'18px',spacing:'sm'})}});
  } catch(err) {
    console.error('Parent binding management failed',err?.name||'Error');
    await reply(env,event.replyToken,{type:'text',text:'目前無法讀取綁定資料，請稍後再試。'});
  }
}
async function cancelMonthlyBinding(
  event,
  env,
  base
) {
  const userId = getUserId(event);
  if (
    userId &&
    env.MONTHLY_BINDINGS &&
    env.TUTORFLOW_TEACHER_UID
  ) {
    await env.MONTHLY_BINDINGS.delete(
      stateKey(env, userId)
    );
  }
  await reply(
    env,
    event.replyToken,
    textMessage(
      "已取消本次綁定操作。",
      base
    )
  );
}
async function handleBindingText(
  event,
  env,
  base
) {
  if (!bindingReady(env)) {
    return false;
  }
  const userId = getUserId(event);
  if (!userId) {
    return false;
  }
  const key = stateKey(env, userId);
  const state =
    await env.MONTHLY_BINDINGS.get(
      key,
      "json"
    );
  if (
    !state ||
    state.action !== "awaiting_student_name"
  ) {
    return false;
  }
  const name =
    event.message.text.trim();
  if (
    name === "取消" ||
    name === "取消操作"
  ) {
    await cancelMonthlyBinding(
      event,
      env,
      base
    );
    return true;
  }
  if (
    Date.now() - state.createdAt >
    BINDING_TTL * 1000
  ) {
    await env.MONTHLY_BINDINGS.delete(key);
    await reply(
      env,
      event.replyToken,
      textMessage(
        "本次綁定操作已逾時，請重新點選家長綁定。",
        base
      )
    );
    return true;
  }
  if (!/^\p{Script=Han}{2}$/u.test(name)) {
    await reply(
      env,
      event.replyToken,
      bindingInputMessage(
        "請輸入兩個中文字的學生姓名，或點擊取消操作。"
      )
    );
    return true;
  }
  if (Number(state.attempts || 0) >= 5) {
    await env.MONTHLY_BINDINGS.delete(key);
    await reply(
      env,
      event.replyToken,
      textMessage(
        "查詢次數已達上限，請與老師聯繫。",
        base
      )
    );
    return true;
  }
  try {
    const matches =
      await findStudentsByExactName(
        env,
        name
      );
    if (matches.length === 0) {
      const remaining = Math.max(
        60,
        Math.ceil(
          (
            state.createdAt +
            BINDING_TTL * 1000 -
            Date.now()
          ) / 1000
        )
      );
      await env.MONTHLY_BINDINGS.put(
        key,
        JSON.stringify({
          ...state,
          attempts:
            Number(state.attempts || 0) + 1
        }),
        {
          expirationTtl: remaining
        }
      );
      await reply(
        env,
        event.replyToken,
        bindingInputMessage(
          "查無符合的學生資料，請確認姓名後重新輸入。"
        )
      );
      return true;
    }
    if (matches.length !== 1) {
      await env.MONTHLY_BINDINGS.delete(key);
      await reply(
        env,
        event.replyToken,
        textMessage(
          "目前無法確認學生資料，請與老師聯繫。",
          base
        )
      );
      return true;
    }
    const student = matches[0];
    const result =
      await saveStudentBinding(
        env,
        student.id,
        userId
      );
    await env.MONTHLY_BINDINGS.delete(key);
    if (result === "conflict" || result === "student-unavailable" || result === "limit") {
      await reply(
        env,
        event.replyToken,
        textMessage(
          result === 'limit' ? '此 LINE 已綁定兩位學生；如需更換，請與老師聯繫。' : '目前無法完成綁定，請與老師聯繫。',
          base
        )
      );
      return true;
    }
    if (result === "existing") {
      await tryLinkParentRichMenu(env,userId);
      await reply(
        env,
        event.replyToken,
        textMessage(
          "這位學生已經綁定完成，不需要重複操作。",
          base
        )
      );
      return true;
    }
    await tryLinkParentRichMenu(env,userId);
    await reply(
      env,
      event.replyToken,
      textMessage(
        "✅ 家長綁定成功！\n\n" +
        "已成功綁定學生！\n\n" +
        "可點選「查看課表」查看已綁定學生的課程，也能接收老師的課務與月結通知。\n\n若之後要綁定第二位學生，請在聊天室輸入「學生綁定」。",
        base
      )
    );
    return true;
  } catch (error) {
    console.error(
      "Monthly binding failed:",
      error?.name || "Error"
    );
    await reply(
      env,
      event.replyToken,
      bindingInputMessage(
        "目前暫時無法完成綁定，請稍後再試。"
      )
    );
    return true;
  }
}
// ========================================
// 儲存學生與 LINE 帳號關聯
// ========================================
async function saveStudentBinding(env,studentId,userId) {
  if(!/^[\w.-]{1,160}$/.test(studentId)||!/^U[0-9a-f]{32}$/i.test(userId))return 'conflict';
  const pKey=parentKey(env,userId),sKey=studentKey(env,studentId);
  const [record,other]=await Promise.all([env.MONTHLY_BINDINGS.get(pKey,'json'),env.MONTHLY_BINDINGS.get(sKey,'json')]);
  const token=await firebaseAccessToken(env);
  if(!await readStudentIndexActive(env,studentId,token))return 'student-unavailable';
  const {workspace}=await loadMonthlyWorkspace(env,token);
  if(!workspace.students.some(x=>x.id===studentId))return 'student-unavailable';
  const active=await activeParentBindings(env,userId,record,token,workspace);
  if(active.some(x=>x.studentId===studentId))return 'existing';
  if(active.length>=2)return 'limit';
  const otherActive=other?.studentId===studentId&&await monthlyBindingIsActive(env,other,token,workspace)?other:null;
  if(otherActive&&otherActive.lineUserId!==userId)return 'conflict';
  // Keep one active binding per student; add a second binding without overwriting the first.
  const binding=otherActive||{teacherUid:teacherUid(env),studentId,lineUserId:userId,status:'active',boundAt:new Date().toISOString(),bindingId:crypto.randomUUID()};
  // Prevent accidental duplicate writes for parallel binding messages (best-effort on KV).
  const next=[...active,binding];
  await env.MONTHLY_BINDINGS.put(sKey,JSON.stringify(binding));
  await env.MONTHLY_BINDINGS.put(pKey,JSON.stringify({version:2,bindings:next}));
  return 'created';
}
// 核對學生至家長及家長至學生兩份綁定。
async function getBoundParent(
  env,
  studentId,
  accessToken,
  workspace,
  activeStudentIds = null
) {
  if (!env.MONTHLY_BINDINGS) return null;
  const binding =
    await env.MONTHLY_BINDINGS.get(
      studentKey(env, studentId),
      "json"
    );
  if (!validMonthlyBinding(binding, teacherUid(env)) || binding.studentId !== studentId) return null;
  if (!await monthlyBindingIsActive(env, binding, accessToken, workspace, activeStudentIds)) return null;
  const reverse=await env.MONTHLY_BINDINGS.get(parentKey(env,binding.lineUserId),'json');
  return parentBindingEntries(reverse).some(x=>sameMonthlyBinding(binding,x))?binding:null;
}
// ========================================
// Firebase Service Account OAuth
// ========================================
let firebaseTokenCache = null;
function base64Url(bytes) {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}
function encodeJwtObject(obj) {
  return base64Url(
    new TextEncoder().encode(
      JSON.stringify(obj)
    )
  );
}
function pemToArrayBuffer(pem) {
  const normalized = pem
    .replace(/\\n/g, "\n")
    .replace(
      /-----BEGIN PRIVATE KEY-----/g,
      ""
    )
    .replace(
      /-----END PRIVATE KEY-----/g,
      ""
    )
    .replace(/\s/g, "");
  return Uint8Array.from(
    atob(normalized),
    char => char.charCodeAt(0)
  ).buffer;
}
async function firebaseAccessToken(env) {
  if (!env.FIREBASE_SERVICE_ACCOUNT) {
    throw new Error(
      "Missing Firebase service account"
    );
  }
  let account;
  try {
    account = JSON.parse(
      env.FIREBASE_SERVICE_ACCOUNT
    );
  } catch {
    throw new Error(
      "Invalid service account JSON"
    );
  }
  if (
    !account.client_email ||
    !account.private_key
  ) {
    throw new Error(
      "Invalid service account credentials"
    );
  }
  const expectedProject =
    env.FIREBASE_PROJECT_ID ||
    PROJECT_ID;
  if (
    account.project_id &&
    account.project_id !== expectedProject
  ) {
    throw new Error(
      "Firebase project mismatch"
    );
  }
  if (
    firebaseTokenCache &&
    firebaseTokenCache.project === expectedProject &&
    firebaseTokenCache.email ===
      account.client_email &&
    firebaseTokenCache.expiresAt >
      Date.now() + 60000
  ) {
    return firebaseTokenCache.accessToken;
  }
  const kvTokenKey = "oauth:firebase:" + expectedProject + ":" + account.client_email;
  if (env.MONTHLY_BINDINGS) {
    try {
      const cached = await env.MONTHLY_BINDINGS.get(kvTokenKey, "json");
      if (cached?.accessToken && Number(cached.expiresAt) > Date.now() + 60000) {
        firebaseTokenCache = {
          project: expectedProject,
          email: account.client_email,
          accessToken: cached.accessToken,
          expiresAt: Number(cached.expiresAt)
        };
        return cached.accessToken;
      }
    } catch {}
  }
  const now = Math.floor(
    Date.now() / 1000
  );
  const tokenUri =
    "https://oauth2.googleapis.com/token";
  const header = encodeJwtObject({
    alg: "RS256",
    typ: "JWT"
  });
  const claims = encodeJwtObject({
    iss: account.client_email,
    scope:
      "https://www.googleapis.com/auth/datastore",
    aud: tokenUri,
    iat: now,
    exp: now + 3600
  });
  const unsigned =
    header + "." + claims;
  const key =
    await crypto.subtle.importKey(
      "pkcs8",
      pemToArrayBuffer(
        account.private_key
      ),
      {
        name: "RSASSA-PKCS1-v1_5",
        hash: "SHA-256"
      },
      false,
      ["sign"]
    );
  const signature =
    await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      key,
      new TextEncoder().encode(
        unsigned
      )
    );
  const assertion =
    unsigned +
    "." +
    base64Url(
      new Uint8Array(signature)
    );
  const response = await fetch(
    tokenUri,
    {
      method: "POST",
      headers: {
        "Content-Type":
          "application/x-www-form-urlencoded"
      },
      body: new URLSearchParams({
        grant_type:
          "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion
      })
    }
  );
  if (!response.ok) {
    throw new Error(
      "Google OAuth failed: " +
      response.status
    );
  }
  const token = await response.json();
  if (!token.access_token) {
    throw new Error(
      "Missing Google access token"
    );
  }
  const ttlSeconds = Number(token.expires_in || 3600);
  const expiresAt = Date.now() + ttlSeconds * 1000;
  firebaseTokenCache = {
    project: expectedProject,
    email: account.client_email,
    accessToken: token.access_token,
    expiresAt
  };
  if (env.MONTHLY_BINDINGS) {
    try {
      const kvTtl = Math.max(60, Math.min(3000, Math.floor(ttlSeconds) - 300));
      await env.MONTHLY_BINDINGS.put(
        kvTokenKey,
        JSON.stringify({accessToken: token.access_token, expiresAt}),
        {expirationTtl: kvTtl}
      );
    } catch {}
  }
  return token.access_token;
}
// ========================================
// 查詢 TutorFlow 學生索引
// ========================================
async function findStudentsByExactName(
  env,
  name
) {
  const accessToken =
    await firebaseAccessToken(env);
  const uid = teacherUid(env);
  const endpoint =
    firestoreBase(env) +
    "/teachers/" +
    encodeURIComponent(uid) +
    ":runQuery";
  const response = await fetch(
    endpoint,
    {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " + accessToken,
        "Content-Type":
          "application/json"
      },
      body: JSON.stringify({
        structuredQuery: {
          from: [
            {
              collectionId:
                "studentBindingIndex"
            }
          ],
          where: {
            fieldFilter: {
              field: {
                fieldPath: "name"
              },
              op: "EQUAL",
              value: {
                stringValue: name
              }
            }
          },
          limit: 10
        }
      })
    }
  );
  if (!response.ok) {
    throw new Error(
      "Firestore student query failed: " +
      response.status
    );
  }
  const results = await response.json();
  const matches = [];
  for (const item of results) {
    const doc = item.document;
    if (!doc) continue;
    const data =
      decodeFirestoreFields(
        doc.fields || {}
      );
    if (
      data.name !== name ||
      data.active !== true
    ) {
      continue;
    }
    matches.push({
      id: doc.name.split("/").pop()
    });
  }
  return matches;
}
// ========================================
// 幾何 PNG 圖示
// ========================================
const ICONS = {
  "teacher": "iVBORw0KGgoAAAANSUhEUgAAAGAAAABgCAYAAADimHc4AAABuUlEQVR42u3c0bXCIBBFUcNKDxZmGdZjGRZmFb4GzDMYYAjs822A3MvMMOjycgEAAAAAAAAAoDpL7gPX++1Ntv95PZ67dU3EL0+OTolcsTCAAXOztiw4cr4IkILAAAaAAQxAoWPoiEfHlkfrlfDbn2lhxNrDC7dqAHPXcr3f3rVNSGcU/1cxe3uHaYrwURFrmrDOLP6n9LL1+VrpqGoE1MyfR8feer715WL1CIi8Ld3azd/W9Ho8l0/P1oiC6RqxvQK22jg6YVcRDAAD5qX7q4jSxXDvSabVb6C6v4o4MsaW0N/G/PX4KgUVMLb1r/+Gv4rYaqpyxa7VF3R/FdHDGDWbsqGvIvZGQuT6p6oBuWIO8Y1Yryb4Tvhk0cCARn1HaxMT8WPndBcUTLL7Y+cWAYpwnR1Y65RTOtpEgBpwnt3PgAEbuGT3iwA1QHqIm0cEiIAyu7B17i81X9Yg/q6mvEFSkBTEAJzFAH9NU16nEEE/FfOW5kbPH5qCej1JRa1LDVCEz9tEiQARMEb+j1yfCJg9BUXl417qwDJCGJ/ZuET82HdUAxxDGTBkgzNDEwcAAAAAAAAAwE7+AGx/4UsvBfOHAAAAAElFTkSuQmCC",
  "price": "iVBORw0KGgoAAAANSUhEUgAAAGAAAABgCAYAAADimHc4AAACMklEQVR42u2c223DMBAErYN6cGEuw/W4jBSWKpzfQPBTIm/3yJnfBOBpliIpkfLpBAAAAAAAAAAAADADS5VCz9fL3bGu39vPIYeBfG1tK+K1BPIJYFr5lkPQO/lHJz23zhHI5w74qFeNKN8iAKX8R21nB706y88Uv/1bVhCBfO1KLJCvDSFmkT/9JKxe6Txr/3+bj/7nfL3ce9YVLr1e0fO3bSpqCAf5p4kJ5A8aQAX52xoVLwGXbPFK+XsEb2tt/fQcs8gffghyXekcCT+j3siS79LjPq0lq+Z1Jvnbmsq/Da2+zHSoL0a+uAqsiB/4SRgIgACAAOaahHssZ0deGMTo8rPaYAhiDvDvbdPcAd+EkDE+t2qjR+daehc1ypPxq+uUbsi8a3yEIamX/GZD0Mgh9JTfdA4YMYRyRxNnGI5az22RXViVEHoPPV2XodVDyJLfZBnaYonaKpAWcjLldw9A0duPSMqW320IqvggppCfEkCFEFTy0wLICmFPG+oFweLU2xR3i7L3SwJwuXCXGmQbMq8uUL1LlnkXSnfEVCG4yJcOQap5wUm+/A7IfnXhJt8mgIwQXN8/WZ2KUL3EUz4o2h1L6RGC49BjG0DrEJzl2wbQKgR3+dYBHA2hgnz7APaGUEV+iQC+DaGSfJsn4ay1vGMApU5HHxHouilU7nj6HpHOO3KlD86O8OMgpT/QeCe3woGA8l/IPJNc5TTGEJ8oOfz4HgAAAAAAAAAAAAC84g+5J5YCB7R8UgAAAABJRU5ErkJggg==",
  "calendar": "iVBORw0KGgoAAAANSUhEUgAAAGAAAABgCAYAAADimHc4AAABbElEQVR42u3bwY3CMBBGYYjogcIog3q2jC1sq2BPuaxAi+KE32N/7xQUWdi8eMYek9MJAAAAAAAAAGbgnPri6/32WK9/vr6n7ceSHvSzzzP1YxEEshBAAAEggABU2weklo49s2Ufsfjxj9tXCEFyAAjonEsiAT2LlYlCWGs/9siFZoAQRAAIIAAzCfi70kgdSfbQj0vKfPIcuKd+CEFyAAEgYF52S8LOCMwAAkAAAQgl4V52tp/EgYwQBAIIAAEEoKyA1qVcun03+4CWga/XW/8UlWhfega8eurefRrT7eUAOeC4mNv7/fIC/ouzvd8XgoSg42bBu09fuv0Qy9B1sNf77bFl4On2w4Sg1sGn28sBcgAIIABlBVSvZpZdho5SzSw5A0aqZsoBcsC+MbtaNbOcgNGqmUKQELTfLKhYzSy7DB2lmlk+BFWvZsoBcgAIIADxVZD3hM0AAkDAHAJmfCXV7wIAAAAAAIBWfgHqtNydAeYYjwAAAABJRU5ErkJggg==",
  "policy": "iVBORw0KGgoAAAANSUhEUgAAAGAAAABgCAYAAADimHc4AAABZ0lEQVR42u3a0VHDQAyE4eChBwqjDOqhDApLFaEBHhwmPkm33/+ciZ3b00raye0GAAAAAACwjLeuL/bx9flY9az790/ZORzph1/xvPYCJEEAAmTzPuVFX9koKz1fBSSNoZ1uWtfqPBx+7W9lQXoAAZAyhp5tVn956tVj6DPf/8r+NmYP2LWpsyACEAAEuK7hdnzeiCZceSgsiAWBAAQAAQgAAhAABNiY8k34TMy881Z8dD/8Zz5HAMyzoFVV9B9WWN/h8Gutr50AKTF0WwGS/lE33oKurpYV1Ti+CU+3LGNosgBnb+/OjbncgtKmHhZEALSyIGnogKVLGgqLWEV1SEOLrUkaagzd71YTYFC1SEMDLMsYmiyANFQayoJswgPGTmFc8cwvjIM9oKI6hHHF1iSMM4bud6sJMKhahHEBlmUMTRZAGCeMY0EsCARIZmkPSFuyVAABQIBUAZLm+/RdBgAAAACA8/wCIJaPk/OQJV8AAAAASUVORK5CYII=",
  "home": "iVBORw0KGgoAAAANSUhEUgAAAGAAAABgCAYAAADimHc4AAABj0lEQVR42u3bwW3DMAxG4YjwDh2sY3SejtHBOkV7yqUIksZwTJH63ilBAMP8nyhLjn25AAAAAAAAAADwckblk3/7eP+5fv7+/CpZS3QI/9Z3HXBS8Leo1A3RLfxq3RDdwq8mITqGX0lCVA//0Xw/u4ToEH5lCdFl5FeVMKoF/yjsasvUUXnUn3WsJaagowOrMiVFx/ArSYiu4VeREJ3DryAhuoc/u4QxW/CvXqHMtkyNlcL/7/HP7IYxS/gZ6/IZzilWDX+W60KsGv4sEmLl8GeQEKuHny0hhJ8rYZwZ/MzhZ9UxVh/12TXFWSOmI0fUHcLPrT+EnyshhJ8rIYSfK+HwfUDVx8Sz6ttWCf7Z0XmvnutvaaugZx+Kqjg17NmM7clh6zriq0xJIcJcCEhmW7Xwv1NH1tJ6WgGr7DVC+AS4BrhtoAN0QLcNj9dUQcCZHeciPFGoOsAUBAIIAAEEgAACQAABIIAAEEAACJiMl9wf7/xYydH/KegAUxAB6Cag67sD3okAAAAAAAAAgL38AsqjALcimcwFAAAAAElFTkSuQmCC",
  "laptop": "iVBORw0KGgoAAAANSUhEUgAAAGAAAABgCAYAAADimHc4AAABCklEQVR42u3b0bHCIBBA0YShBwuzDOtJGRZmFdqB4wRWAntOAc8XLgv6kW0DAAAAAACAle29/tDtcX9nW7zX8Wxev2Lxxz53cQiMJYAAudUrX1ArnvkmwBGEAAIggAAIIAACCCAAAgiAAAIggAAIIAACCIAAAiCAAAggAAIIgAACIIAACCAAAqwj7CW9rC9vm4BsAbLv9NbnNwEzT4Bzvn0dQi7hFd+Sj9p0pfc/svLif3u+s2HqqjtrlkktV9j9o+6Ss5/bcwp8C5ptArKe/VFTUK78MBnugN3uj7lHfl0Td8Asd4DdH3MX1KgRpOMEWOS4zekOmPGXMH8OkP2infl3BgAAAAAAMN4HF+RXJZXIbC0AAAAASUVORK5CYII=",
  "book": "iVBORw0KGgoAAAANSUhEUgAAAGAAAABgCAYAAADimHc4AAAO0UlEQVR42u2cbYwd1XnHf885Z2bvYvDi4hgTYdEXSMmCgYBQSqRoTSEYe21oKl2nhES11y5pPqAW2oJaJVnftmnUKA1NkYJK45c4UKXcfgjIpqZA6yukNq0pajBsSFjaGHBIF6drY+y9d2bOefph5t7da3ZtL6yNSecvrVa7O3vuOc//Oc/LzJw/lChRokSJEiVKlChRokSJEiVKlChR4pTAzvmIwxgWVQ2XXJJ/VUeExnvaRtJZ08jISRh8LsaoVg39Y0Kt4QE97nUAI4vy6+r1UPxd3zUDA1SrBqBrfv39Sq0Wuq6uVi1jY8KyZeEtfzulBFSrtjCgn/rrymdvXhKScDUhqET2gCTN0WZf7yG+9vCBY++cYcPIiNA/Jows0oKYuSOlPX7byDMZ+Gjcdn1fZaLSp7H+YqvnjKf5ev3NLvsNDFgWLdKj7XByCRgeNp2J37bqDJeEK0TkBhE+BlyBc2d0rk3SI4hpITqqyjjCblGdEDG7fcjGs147ipcW928/Mi3J75SI4WHDxpoiM4xRrVoWRvPdxBsXWidnaRaWqjHvI/irEakI2g/MI4p6NfWvIvw7YrYL5rvJpu98/9TvgML4PWsHl2sc/YZ6f63ABUQOvAcfQIMvgopgjEEAY0Ak/45CUMg8oAdU9Q2MeUm8/ojY7tXMj6ZNHuVvd4xPIcK/LY8v/i/+zE39opyrqT9b4XKBC9TIBXg9V4ycByzA2XyOIhCKjeF9Tn8IAWsNrkibaeqBZ1RoGJWdrc3bn5xiUz05BBTGj9at+BNx0R9hjSH1EIKieEQFFUFUUdHJT1CB4uf21EQFxCAiGJlCkEAW0BBeM8KXWgcrf029nnRyyPGJ6LrObVj9K4L8sYRwLc46KJxBNf8KmhtbVVFVRAI61TLF3FUNCIgWKxCLs8W8QVvJo+mb8z5OvZ7OJqfJbI0f/+aqi3GMoAhBUwRXXOFBBTEWa8DaSU+fXCSohmkXqaId3xEVjM0X6P1zGsI96eYdmzvzAKaJ3Xk8bjQygGho8FIx5k6CforIRiRZ8dlo57OYxjkEUM0dQ0QwJneKfMcqUqyz7Wg5OcoZlUgnmhvSLY9ums2OdSdMQJHAxPklaiIhzTwiUb50gci5YmtOkGXf09T/I6J9YC5DdbEYWQw6nziyiBhEQEO+6KnbXCSAGHxQgg9Ye6nE0aZo/epPGvjzVq32eCcs9deVGoGBAUejkdFoZPN+++OLkjS5XZC7cDamlUKS+ny3tY2vMhkepXCWo3ZG5gHG1Wf/QyavIXqeOHsxzrpO+OzsZjyZD8CngE30959wCHKzTxsmneoriKAwLt4/rKpPWSdPNu/f8fJ0iS5ODiwWdLG2ssvUsoDAUowsFB/6EYmIXB/GGNIMVDMQS+YDmVeJo+tU9bpo/ep/QMNd6eb6c53xG42MajWOz5q4K0nT2yWKFtFKoZlmCBZFQJU4shgzGd/TdALlsAYdQbWJsbslhNfFmT0+cCjrnT/KyL5DNBoZAwPOfeCsD5kkG1DRG0X1KkTOnhJoTCfszgKzJ0BVJhONBpyzJNkzyebtQwBpp3kZsOyCol72wHgC48D3gX8+utQjdXElk/4gYRkid1BxfbRSEAKIJU09ikgcrcDrdfGG1Q+K8met86/8r+jlZ9aJbf4uzl0qaTZpeLCoBiJnEUHT7HEM/yJen5XYjUtkXmrSPMj9Txw8gfCbZQ12A7uBr8RDKwexdjtpFt5JN+WYE6gr+gJLfz2jRqCWx2IajclcMzwsnVq/u9k5CNCEBtCIh5Z/myy+GyO3Yl1MkuaLFDF59SExlWidNls3xXt3/0Qq8SWaBWgmPg9vWBSPNQ5nLd4/p54vplt2fPu4Pch0TWKeb/LkvviQ4+c+nJpXdh8Kc2C5OSJA8kZkeDiPyUc3a5N5hK4FtnPLwIBjWSMwUhXGxiTZ/NgPgKFoaPCr+PBlidwKRIpYjiAoE62ANedgzDnaSjyKIGJyw4sjipym2T7S8IX0UOUB6vWEYQwMmM7nj40Jy4CREX3LvKZ2x+1epF73VKtwby3o2hVuLm7kzBEBM2A2tXsDoYrQaPi2RxZxfmXP+tUfC+jdUomvI/Pgfe7pQRWfKSIWUQ8YKpHTNBsjze6LW82vH37g8bGOM9TqHm0oywYsjeK2ydu9T2VkTrr0k0fA8ICr7D3zGjV67M9wDq/hzexvtu/uELZrl2XZstAuOYvK5/FoaHBIjLmDOL60SNQgIih5gvU+IUkfdBmfn9i2fV8KFBWS75AgdQ95eIzX/9oHxYbFNLOZLeEclTf9fx7Mm0KZazOdDALyBD3SMz+cqY/hot5O1TFt+gAThHj96n9VDd9IsXU2P3KIRmMyhFWrlofqIZUdm6lWH+jpa34miNQE+ggBnBX14e8R2Zhu2v48bcMvWqRFxda5VzNv/epzE2QlGm5Bs2tVjSO2MxUcYCzNSrgeeLITkk5zArpvd0vRJxy7sgIj14h110RZqMmGm75BGv4u+Wb9hS5aq1XLQw+lLZF7o7WDNxG760lCikjksuTLE1t3Pk+1GlOvp+2GrL0be16df60KtyRBV0pkz8UXDSLHmZ90Kr+TgpNHQKuS6pnZTrLsLAKKzrh9raAfIorOIvMInI81Gwn8Ybxh9UPiw7bWlh1PdnLKmjWWahU43DX3ILavyB0+r81V4nWrLsTZT+qrYY0K/RiDBJ83Uc6CTxJN9bt5Fz+tZwTAqNX9+V3Ufu3cUT2NCcjd6pFHDqVw84n8Q++GG8/PsmwDmE+IMxcX3mmZ1/tpffNwE3iC4QFHrZF1biGvHdSjCjFPrRaoVi1rqoa6eNYPXkEl2ihHWsUuo31b4VlC9i2C2Z5+c/sLJ7yy9vjvmRDUvm9zHEzUaq8CG7n9xi9FE/YTYG6VyN5AswXi/qIok0687K7XA6qSrFjxSHRe80emt+fnQyt5RbzfGYzdmh2K/62T8E9kjrWanqwHRieXgBN9YqQIa6qGe+utFLYB2yobbv5oyLKPJFt3/DAfizCrXbhxo2HnzhZDK2u+lfRkPb0Pdj1MGR5wMDdPtU7nJHyidZNC3Xe6zYfqoSkPPwU89bZLv6J7TTc/unWap3hFp/7uP6w+PQiY6rn1uu9UPLNt5qYbr/0Mt9Hw73Cs/xcEvL0u+lSMc5JgKFESUBJQoiSgJKBESUBJQImSgJKAEiUBJQElSgJKAkqUBJQElCgJKAkoURJQElCiJKAkoERJQElAiZKAkoASJQE/SziVryZK55jqXEvRzMXc2sePxsakkJ85JTpGc0vAyIh0XjWHt+ry5O/Zdy+6fQ1wCoiRLmGmqbpEM71DOjxs2LXL5MdZFykLFhggnGYEqOS6PBsDIu1Xzbtx2/V9UdazRL0/Mzu75wW+9vCBGRY9d8QMDxvYZY5r6M8OLnAT/kLjovdrphVrwmtNZ0aY13uYWm0CCFPeZPen4w7wxfv4jttuObvSPNgfIhZqkMug0INIQj/COeIiid/IxhkaHFXlFWCPGPNs8OkrWa8d5b4d49MaaTaaQbm0QFsNK7zF0DZaoiFcBiwVYQlNuRDjFmANYiCoIU79QT1w+A2GVr2IskcIr0sU7w5Nvy8Vs68jyvDuEiCGzCPCVdHawX9i79OLxcj7Q+z6MIJEZlIRBdqyNYqRBRhztRi5GjG/jgaMOuIm3cRY+70g4dXsQO8zxSl1yyUjxw4xiw85arUWgPutmz8ihBtIwlKxUwztDCIun1tbSieokqShiPqCMX1iTB/GLMHIrwJoUMT4EEs4GFR+KpnP5RNQf+oIEOmO46og5myJ7LWdxWTZMXR5VDrXIdrRB0JMToydJCaE/Azx/Ik9snbwD1pb649RL3YDR46OgrlA0b07W/HQ8l9Wie+R4JcTRwYzjaE7c5tyBHVSZEpRDfgg+KBdIlMiFiMLRGQB/qhUoJwKtZRioV2/UyUtvAfRXM3hKF0eYwq5MtqGmNQHyq8N0xKjGCK3VEV3xkOrt9gsfH5iW30fawenOgVewgGAeP2qL4DcKc72kaTKRJLlBHetQTvCTMaYjmKXKYRgundGfgJTpe1QGSEU44ntMr/Qc9IJ8IE3jEUQ8WgRXyc9WLq04drhJ80m1Ot+sjBaeNiFAguJXS9SaMpNXfCkcFNuqDTLP6fSs85LtiJat/JOUTXFWAYfMCrL47UrvyJxPKCtBJLEg9huJ5hiaCWfX+on1If9eB0FngU9gOrlInI+8Eug84kim5Mz3TxRVDKs6UEKGZ5LTvws8ew144Bo79MPy7yeVWSBjvFyBalxREc16DjO7ib4UePcXiG81JzX+zr31CcAuKPaW2kmCzUNF2kWlqqVX0B1KaoXCbKQyPYixW5J0raWm0HJsMZhDGSp7/LAjphe5otrQQo9IxFIsyOK/hSRFxHZI17/W5zZI5F5sVmJ93fmdlR1FCe6WGy8RNPkasW8D2EpGi4SZD7O9mEMWIM2Wy+naXQl3/rO/86mf5jtCcS2yGkUzT9yC9ZdLkm2X4w83ZGgvK9QOjwGgTMeDZ1KTBouw5krET6dG9C31a9yw3ZvfyYTodicKHHEEdpMdhpjvipWf9CE/dPKY05X7x+r9L2j2suBQ2dWxHzQq71InC6IJlrbCmWWk6iaOJtmp39M2AUsWqSFttvUw87CMMJIVTrXzaBE2zO06joVvkgUfZgkLSQxO8af3B15LmqHKqNp+mPgc+mm7VuOaei3zm367v0485xiT529R78dIw8MWJa1O+A562QniRkr1KsajYzbrori7Ly7Efl9nO2jleQKVtYIIm01wzzcqEJgi2XicxObn/gxU84eF6vVOXGyPBKYjujTxoafURz2FO+AucWUBizesOIDqu4vxcgKjEFb6aiIvkYcfRSAzD8vXn+vtXXHYwAdNcXTGKc/AW1MMWa0buUaqcT3aiv9nVT9k3EU/1Az/1ep+8mfcv9/pHMieVxihkTZTuS3DCzk9hvzuvvW5ed17ZgSpyAsvTUe2/fUjv4ZgHQMrqXhS5QoUaJEiRIlSpQoUaJEiRIlSpQoUaJEiRIlSsyA/wNPI9xTvU4T3QAAAABJRU5ErkJggg==",
  "binding": "iVBORw0KGgoAAAANSUhEUgAAAGAAAABgCAYAAADimHc4AAAB1klEQVR42u2ayZUCMQxEQc85EBhhEA9hEBhRwGkOw5v22E3bKkv/X4EGqrR5OZ0AAAAAAAAAAAAAAAAAInPe+8HL7fpCvt88749uPQ3xj2OPLoZsvmAABuSmeDagjDWfDKAEAQZE7AGjamn03lJUhf98T1QjiqrwWYywFcQ/evRLa8BR4kUyoaj8kL9KS4ZNP/OO/uf9cd6q67XXophjalGfbRQ1z+inFzhmQG9UR80CtiIwIDcFCdr7zIgySAZ0NPkRTd9U/pzaxDPr+6YYMGqCGfXcmWabUoqrz/tL94DalsKWwLXXIkS/1BSkEOUeJ3O2Ygr3POcni/4z2OtYdHoP+PbP9IrfIrLnmbRLE65tMx/5GeWGLjEFtYh6lPBbJnjfyJBowiPXCXvKzizxU2xF7BFy5tb3lAwYWXdbxKplgqf4UzJgdNNTFVbCALWJo6Xhp5qCPIyu3cAIlQHKB+afYnuWp6JWBvaae7ldXz3PVukJli36UzXhUVEX6YqKRYr+FTPPVot+SpBIBEa5tGtEf6ImjLEOBhD9Ew3wWGEqrWolVsIeAqycZdwNxQAMAAzAAMAADICV1wEcwpABGAAYkMMAdjjRBQAAAAAAAAAAAAAA2nkDMKkGAwZIrtcAAAAASUVORK5CYII="
};
function iconPNG(name) { return Uint8Array.from(atob(ICONS[name]), c => c.charCodeAt(0)); }
async function verifyAdmin(request, expected) {
  const token = (
    request.headers.get(
      "authorization"
    ) || ""
  ).replace(/^Bearer\s+/i, "");
  if (
    !expected ||
    !token ||
    token.length > 512
  ) {
    return false;
  }
  const encoder =
    new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest(
      "SHA-256",
      encoder.encode(token)
    ),
    crypto.subtle.digest(
      "SHA-256",
      encoder.encode(expected)
    )
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) {
    diff |= x[i] ^ y[i];
  }
  return diff === 0;
}
function jsonReply(body, status = 200, extraHeaders = {}) {
  return new Response(
    JSON.stringify(body),
    {
      status,
      headers: {
        "Content-Type":
          "application/json; charset=utf-8",
        "Cache-Control":
          "no-store",
        "X-Content-Type-Options":
          "nosniff",
        ...extraHeaders
      }
    }
  );
}
async function verifyTeacherFirebaseIdToken(env, idToken, fetcher = fetch) {
  if (!idToken || idToken.length > 8192 ||
      !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(idToken)) {
    return false;
  }
  const apiKey = env.FIREBASE_WEB_API_KEY;
  if (!apiKey) return false;
  let uid;
  try {
    uid = teacherUid(env);
  } catch {
    return false;
  }
  try {
    const authUrl = new URL("https://identitytoolkit.googleapis.com/v1/accounts:lookup");
    authUrl.searchParams.set("key", apiKey);
    const auth = await fetcher(authUrl.href, {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({idToken}),
      redirect: "manual",
      signal: AbortSignal.timeout(10000)
    });
    if (!auth.ok) return false;
    const {users} = await auth.json();
    const teacher = users?.[0];
    return users?.length === 1 &&
      teacher?.localId === uid &&
      teacher.emailVerified === true &&
      !teacher.disabled;
  } catch {
    return false;
  }
}
// ========================================
// Rich Menu API
// ========================================
async function handleMonthlyAdmin(request, env, pathname) {
  const isStudentList = pathname === "/admin/monthly-students";
  const isHistory = pathname === "/admin/monthly-history";
  const isSending = pathname === "/admin/monthly-send";
  const origin = request.headers.get("Origin");
  const requestOrigin = new URL(request.url).origin;
  const allowedTutorFlowOrigin = env.TUTORFLOW_ADMIN_ORIGIN || "https://naco727.github.io";
  const isSameOrigin = !origin || origin === requestOrigin;
  const isAllowedCrossOrigin = Boolean(origin && origin === allowedTutorFlowOrigin);
  const corsHeaders = isAllowedCrossOrigin
    ? {"Access-Control-Allow-Origin": origin, "Vary": "Origin"}
    : {"Vary": "Origin"};
  const replyJson = (body, status = 200) => jsonReply(body, status, corsHeaders);
  if (request.method === "OPTIONS") {
    if (!isSameOrigin && !isAllowedCrossOrigin) {
      return replyJson({error: "請從老師月結管理頁或 TutorFlow 操作。"}, 403);
    }
    return new Response(null, {
      status: 204,
      headers: {
        ...corsHeaders,
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Authorization, Content-Type",
        "Cache-Control": "no-store"
      }
    });
  }
  if (!isSameOrigin && !isAllowedCrossOrigin) {
    return replyJson({error: "請從老師月結管理頁操作。"}, 403);
  }
  if (request.method !== (isStudentList || isHistory ? "GET" : "POST")) {
    return replyJson({error: "不支援這個請求方式。"}, 405);
  }
  const monthlyKey = env.MONTHLY_ADMIN_KEY;
  if (typeof monthlyKey !== "string" || monthlyKey.length < 32 || monthlyKey.length > 512 ||
      monthlyKey === env.RICHMENU_ADMIN_KEY) {
    return replyJson({error: "請在 Worker 設定獨立的 MONTHLY_ADMIN_KEY，長度至少 32 字元。"}, 503);
  }
  const authorization = request.headers.get("Authorization") || "";
  if (!authorization.startsWith("Bearer ")) {
    return replyJson({error: "月結管理密鑰或登入憑證不正確。"}, 403);
  }
  const bearerToken = authorization.slice("Bearer ".length);
  const authorizedByKey = isSameOrigin && await verifyAdmin(request, monthlyKey);
  const authorizedByFirebase = !authorizedByKey && await verifyTeacherFirebaseIdToken(env, bearerToken);
  if (!authorizedByKey && !authorizedByFirebase) {
    return replyJson({error: "月結管理密鑰或登入憑證不正確。"}, 403);
  }
  let selection;
  if (!isStudentList && !isHistory) {
    selection = await request.json().catch(() => null);
    if (typeof selection?.studentId !== "string" || !/^[\w.-]{1,160}$/.test(selection.studentId) ||
        typeof selection?.month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(selection.month)) {
      return replyJson({error: "請選擇有效的學生與月份。"}, 400);
    }
  }
  if (isSending && (selection.confirmed !== true || typeof selection.note !== "string" ||
      selection.note.length > 200 || !validMonthlyTicket(selection.ticket))) {
    return replyJson({error: "請重新預覽月結、核對家長後再送出。"}, 400);
  }
  let stage = "老師 UID 設定";
  try {
    const uid = teacherUid(env);
    if (isHistory) {
      stage = "月結紀錄";
      const cursor = new URL(request.url).searchParams.get("cursor") || "";
      if (cursor.length > 2048) return replyJson({error: "無法載入下一頁。"}, 400);
      return replyJson(await listMonthlyHistory(env, uid, cursor));
    }
    stage = "Firebase OAuth";
    const accessToken = await firebaseAccessToken(env);
    if (isStudentList) {
      stage = "Firestore 學生索引";
      const students = await listMonthlyStudents(env, uid, accessToken);
      if (!students.length) return replyJson({students});
      stage = "Firestore 工作區";
      const {workspace} = await loadMonthlyWorkspace(env, accessToken, uid);
      const timingById = new Map(workspace.students.map(student => [student.id, studentSettlementTiming(student)]));
      return replyJson({
        students: students
          .filter(student => timingById.has(student.id))
          .map(student => ({...student, settlementTiming: timingById.get(student.id)}))
      });
    }
    stage = "Firestore 工作區";
    const {revision, workspace} = await loadMonthlyWorkspace(env, accessToken, uid);
    const studentExists = workspace.students.some(student => student.id === selection.studentId);
    if (!studentExists || !await readStudentIndexActive(env, selection.studentId, accessToken)) {
      await getBoundParent(env, selection.studentId, accessToken, workspace);
      return replyJson({error: "這位學生已從月結名單移除，請重新載入學生。"}, 404);
    }
    stage = "計算本月課程費用";
    const statement = tutorFlowStudentMonth(workspace, selection.studentId, selection.month);
    if (isSending) return await sendMonthlyStatement(env, monthlyKey, statement, revision, selection, accessToken, workspace, corsHeaders);
    const recipient = statement.rows.length
      ? await previewMonthlyRecipient(env, monthlyKey, statement, revision, accessToken, workspace)
      : {message: statement.settlementTiming === "monthEnd" ? "本月沒有已完成的課程。" : "本月沒有可寄送的課程。"};
    return replyJson({revision, ...statement, recipient});
  } catch (error) {
    if (error.code === "workspace-not-found" || error.code === "student-not-found") {
      return replyJson({error: error.message}, 404);
    }
    if (error.code === "workspace-conflict") {
      return replyJson({error: error.message}, 409);
    }
    const detail = describeMonthlyError(error, stage);
    console.error("Monthly admin request failed", {route: pathname, ...detail});
    return replyJson({
      error: `${detail.stage}失敗（${detail.code}${detail.upstreamStatus ? " / HTTP " + detail.upstreamStatus : ""}）。${detail.reason}`,
      stage: detail.stage, code: detail.code, upstreamStatus: detail.upstreamStatus
    }, 502);
  }
}
function tutorFlowNoteSections(note) {
  if (!note || typeof note.content !== "string" || !note.content.trim()) return null;
  const sections = [
    ["本堂內容", note.content],
    ["學生表現", note.performance],
    ["待加強", note.weakness],
    ["回家作業", note.homework],
    ["下次教學計畫", note.nextPlan]
  ].filter(([, value]) => typeof value === "string" && value.trim());
  return sections.map(([label, value]) => label + "：" + value.trim()).join("\n\n");
}
function resolveLessonForWebNote(workspace, noteId, requestedCourseId = "") {
  if (!Array.isArray(workspace.notes)) return null;
  const note = workspace.notes.find(n => n && n.id === noteId);
  if (!note || typeof note.studentId !== "string" || typeof note.date !== "string") return null;
  const report = tutorFlowNoteSections(note);
  if (!report) return null;
  const targetCourseId = note.courseId || requestedCourseId || "";
  let course = null;
  if (targetCourseId) {
    const matched = workspace.courses.find(c => c && c.id === targetCourseId && c.studentId === note.studentId);
    if (matched) course = matched;
  }
  if (!course) {
    const sameDay = workspace.courses.filter(c => c && c.studentId === note.studentId && c.date === note.date && c.status !== "cancelled");
    if (sameDay.length === 1) course = sameDay[0];
  }
  if (!course) {
    course = {id: "note:" + note.id, studentId: note.studentId, date: note.date, start: "", end: ""};
  }
  const student = workspace.students.find(s => s && s.id === note.studentId);
  const studentName = student?.name || course.studentNameSnapshot || "學生";
  return {note, course, studentName, report};
}
function lessonTicketBody(binding, noteId, courseId, digest, ticket) {
  return JSON.stringify([
    "tutorflow-lesson-send", binding.teacherUid, binding.lineUserId, binding.boundAt,
    binding.studentId, noteId, courseId, digest, ticket.expiresAt
  ]);
}
function validLessonTicket(ticket) {
  return Number.isSafeInteger(ticket?.expiresAt) &&
    typeof ticket.digest === "string" && /^[0-9a-f]{64}$/.test(ticket.digest) &&
    typeof ticket.signature === "string" && /^[A-Za-z0-9+/]{43}=$/.test(ticket.signature);
}
async function handleLessonAdmin(request, env, pathname, base) {
  const isSending = pathname === "/admin/lesson-send";
  const origin = request.headers.get("Origin");
  const requestOrigin = new URL(request.url).origin;
  const allowedTutorFlowOrigin = env.TUTORFLOW_ADMIN_ORIGIN || "https://naco727.github.io";
  const isSameOrigin = !origin || origin === requestOrigin;
  const isAllowedCrossOrigin = Boolean(origin && origin === allowedTutorFlowOrigin);
  const corsHeaders = isAllowedCrossOrigin
    ? {"Access-Control-Allow-Origin": origin, "Vary": "Origin"}
    : {"Vary": "Origin"};
  const replyJson = (body, status = 200) => jsonReply(body, status, corsHeaders);
  if (request.method === "OPTIONS") {
    if (!isSameOrigin && !isAllowedCrossOrigin) {
      return replyJson({error: "請從 TutorFlow 網頁操作。"}, 403);
    }
    return new Response(null, {
      status: 204,
      headers: {
        ...corsHeaders,
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Authorization, Content-Type",
        "Cache-Control": "no-store"
      }
    });
  }
  if (!isSameOrigin && !isAllowedCrossOrigin) {
    return replyJson({error: "請從 TutorFlow 網頁操作。"}, 403);
  }
  if (request.method !== "POST") {
    return replyJson({error: "不支援這個請求方式。"}, 405);
  }
  const monthlyKey = env.MONTHLY_ADMIN_KEY;
  if (typeof monthlyKey !== "string" || monthlyKey.length < 32 || monthlyKey.length > 512 ||
      monthlyKey === env.RICHMENU_ADMIN_KEY) {
    return replyJson({error: "Worker 尚未正確設定 MONTHLY_ADMIN_KEY。"}, 503);
  }
  const authorization = request.headers.get("Authorization") || "";
  if (!authorization.startsWith("Bearer ")) {
    return replyJson({error: "登入憑證不正確。"}, 403);
  }
  const bearerToken = authorization.slice("Bearer ".length);
  const authorizedByKey = isSameOrigin && await verifyAdmin(request, monthlyKey);
  const authorizedByFirebase = !authorizedByKey && await verifyTeacherFirebaseIdToken(env, bearerToken);
  if (!authorizedByKey && !authorizedByFirebase) {
    return replyJson({error: "僅限授權教師帳號發送課程紀錄。"}, 403);
  }
  const body = await request.json().catch(() => null);
  const noteId = typeof body?.noteId === "string" ? body.noteId.trim() : "";
  const requestedCourseId = typeof body?.courseId === "string" ? body.courseId.trim() : "";
  if (!noteId || !/^[\w.-]{1,160}$/.test(noteId) || (requestedCourseId && !/^[\w.-]{1,160}$/.test(requestedCourseId))) {
    return replyJson({error: "請選擇有效的教學紀錄。"}, 400);
  }
  if (isSending && (body.confirmed !== true || !validLessonTicket(body.ticket))) {
    return replyJson({error: "請重新預覽課程紀錄、核對家長後再送出。"}, 400);
  }
  if (!env.MONTHLY_BINDINGS || !env.LINE_CHANNEL_ACCESS_TOKEN) {
    return replyJson({error: "Worker 尚未設定 LINE 傳送憑證或綁定儲存區。"}, 503);
  }
  let stage = "老師 UID 設定";
  try {
    const uid = teacherUid(env);
    stage = "Firebase OAuth";
    const accessToken = await firebaseAccessToken(env);
    stage = "Firestore 工作區";
    const {workspace} = await loadMonthlyWorkspace(env, accessToken, uid);
    const resolved = resolveLessonForWebNote(workspace, noteId, requestedCourseId);
    if (!resolved) {
      return replyJson({error: "雲端工作區找不到這份教學紀錄（或本堂內容為空），請先確認已同步。"}, 404);
    }
    const {note, course, studentName, report} = resolved;
    const message = tutorFlowLessonMessage(studentName, course, report);
    if (message.length > 2000) {
      return replyJson({error: "這份課程紀錄超過 2,000 字，請先在 TutorFlow 精簡內容再發送。"}, 422);
    }
    const digest = monthlyHex(await monthlyDigest(JSON.stringify([course.id, note.studentId, course.date, report, message])));
    const logKey = teacherLessonLogKey(env, course.id, digest);
    const prior = await env.MONTHLY_BINDINGS.get(logKey, "json");
    const alreadySent = prior?.status === "sent";
    const binding = await getBoundParent(env, note.studentId, accessToken, workspace);

    if (!isSending) {
      if (!binding) {
        return replyJson({
          noteId: note.id, courseId: course.id, studentId: note.studentId, studentName,
          date: course.date, start: course.start || "", end: course.end || "", report,
          alreadySent, recipient: {message: "這位學生目前沒有有效家長綁定。"}
        });
      }
      let recipient;
      try {
        const profileRes = await fetch("https://api.line.me/v2/bot/profile/" + encodeURIComponent(binding.lineUserId), {
          headers: {Authorization: "Bearer " + env.LINE_CHANNEL_ACCESS_TOKEN},
          redirect: "manual"
        });
        if (!profileRes.ok) {
          recipient = {message: "暫時無法核對已綁定家長的 LINE 顯示名稱。"};
        } else {
          const profile = await profileRes.json();
          const displayName = typeof profile?.displayName === "string" ? profile.displayName.trim().slice(0, 100) : "";
          if (!displayName || profile.userId !== binding.lineUserId) {
            recipient = {message: "LINE 回傳的家長資料與綁定不符。"};
          } else if (alreadySent) {
            recipient = {displayName, message: "這個版本的課程紀錄已發送過，無須重複發送。"};
          } else {
            const ticket = {expiresAt: Date.now() + 15 * 60 * 1000, digest};
            ticket.signature = await signMonthlyData(lessonTicketBody(binding, note.id, course.id, digest, ticket), monthlyKey);
            recipient = {displayName, ticket};
          }
        }
      } catch {
        recipient = {message: "暫時無法核對家長綁定，請稍後重試。"};
      }
      return replyJson({
        noteId: note.id, courseId: course.id, studentId: note.studentId, studentName,
        date: course.date, start: course.start || "", end: course.end || "", report,
        alreadySent, recipient
      });
    }

    if (body.ticket.expiresAt <= Date.now()) {
      return replyJson({error: "預覽已逾時，請重新預覽後再送出。"}, 409);
    }
    if (!binding || body.ticket.digest !== digest ||
        !await validSignature(lessonTicketBody(binding, note.id, course.id, digest, body.ticket), body.ticket.signature, monthlyKey)) {
      return replyJson({error: "課程紀錄或家長綁定已變更，請重新預覽後再送出。"}, 409);
    }
    if (alreadySent) {
      return replyJson({accepted: true, alreadyAccepted: true});
    }
    const retryKey = await teacherLessonRetryKey(env, course.id, digest);
    const alreadyAccepted = await pushMessage(
      env,
      binding.lineUserId,
      tutorFlowLessonFlex(studentName, course, report, base),
      retryKey
    );
    await env.MONTHLY_BINDINGS.put(logKey, JSON.stringify({
      status: "sent",
      courseId: course.id,
      noteId: note.id,
      studentId: note.studentId,
      date: course.date,
      digest,
      lineUserId: binding.lineUserId,
      sentAt: new Date().toISOString()
    }));
    return replyJson({accepted: true, alreadyAccepted});
  } catch (error) {
    if (error.code === "workspace-not-found") return replyJson({error: error.message}, 404);
    if (error.code === "workspace-conflict") return replyJson({error: error.message}, 409);
    const detail = describeMonthlyError(error, stage);
    console.error("Lesson admin request failed", {route: pathname, ...detail});
    return replyJson({
      error: `${detail.stage}失敗（${detail.code}${detail.upstreamStatus ? " / HTTP " + detail.upstreamStatus : ""}）。${detail.reason}`
    }, 502);
  }
}
function monthlyTicketBody(binding, statement, revision, ticket) {
  return JSON.stringify([
    "tutorflow-monthly-send", binding.teacherUid, binding.lineUserId, binding.boundAt,
    statement.studentId, statement.month, revision, ticket.expiresAt, ticket.retryKey
  ]);
}
async function signMonthlyData(body, secret) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret),
    {name: "HMAC", hash: "SHA-256"}, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(body));
  return btoa(String.fromCharCode(...new Uint8Array(signature)));
}
function validMonthlyTicket(ticket) {
  return Number.isSafeInteger(ticket?.expiresAt) &&
    typeof ticket.retryKey === "string" &&
    new RegExp("^" + MONTHLY_FLOW_ID + "$", "i").test(ticket.retryKey) &&
    typeof ticket.signature === "string" && /^[A-Za-z0-9+/]{43}=$/.test(ticket.signature);
}
async function previewMonthlyRecipient(env, secret, statement, revision, accessToken, workspace) {
  if (!env.LINE_CHANNEL_ACCESS_TOKEN) return {message: "Worker 尚未設定 LINE 傳送憑證。"};
  try {
    const binding = await getBoundParent(env, statement.studentId, accessToken, workspace);
    if (!binding) return {message: "這位學生目前沒有可核對的家長綁定。"};
    const response = await fetch("https://api.line.me/v2/bot/profile/" + encodeURIComponent(binding.lineUserId), {
      headers: {Authorization: "Bearer " + env.LINE_CHANNEL_ACCESS_TOKEN},
      redirect: "manual"
    });
    if (!response.ok) return {message: "暫時無法核對已綁定家長的 LINE 顯示名稱。"};
    const profile = await response.json();
    const displayName = typeof profile?.displayName === "string" ? profile.displayName.trim().slice(0, 100) : "";
    if (!displayName || profile.userId !== binding.lineUserId) {
      return {message: "LINE 回傳的家長資料與綁定不符。"};
    }
    const ticket = {expiresAt: Date.now() + 15 * 60 * 1000, retryKey: crypto.randomUUID()};
    ticket.signature = await signMonthlyData(monthlyTicketBody(binding, statement, revision, ticket), secret);
    return {displayName, ticket};
  } catch {
    return {message: "暫時無法核對家長綁定。請稍後重新預覽。"};
  }
}
function monthlyCardMoney(amount) {
  return money(Math.round(amount));
}
function monthlyCardHours(hours) {
  return Number(hours.toFixed(2)) + " 小時";
}
function monthlyCardSummary(statement) {
  return b([
    t("本月課程費用", {size: "sm", color: C.deep}),
    t(monthlyCardMoney(statement.totals.amount), {
      size: "xxl", weight: "bold", color: C.deep
    }),
    t("共 " + statement.rows.length + " 堂 · " + monthlyCardHours(statement.totals.hours),
      {size: "xs", color: C.muted})
  ], {backgroundColor: C.mint, cornerRadius: "12px", paddingAll: "13px", spacing: "xs"});
}
function monthlyCardLesson(row, showFee) {
  const [, month, day] = row.date.split("-");
  const weekday = new Date(row.date + "T00:00:00Z").getUTCDay();
  const contents = [
    b([
      t(month + "/" + day, {size: "sm", weight: "bold", color: C.deep, wrap: false}),
      t("週" + "日一二三四五六"[weekday], {size: "xs", color: C.muted})
    ], {spacing: "xs", width: "52px", flex: 0}),
    b([
      t(row.start + "–" + row.end, {size: "sm", weight: "bold"}),
      t(monthlyCardHours(row.hours), {size: "xs", color: C.muted})
    ], {spacing: "xs", flex: 1})
  ];
  if (showFee) {
    contents.push(t(monthlyCardMoney(row.amount), {
      size: "sm", weight: "bold", color: C.deep, align: "end", flex: 0
    }));
  }
  return r(contents, {spacing: "sm", paddingTop: "7px", paddingBottom: "7px"});
}
function buildMonthlyStatementFlex(statement, {showFees, actions, note = ""}) {
  if (statement.rows.length > 110) return null;
  const isMonthEnd = statement.settlementTiming === "monthEnd";
  const studentName = Array.from(statement.studentName).slice(0, 60).join("");
  const [year, month] = statement.month.split("-");
  const monthLabel = year + " 年 " + Number(month) + " 月";
  const heading = showFees
    ? (isMonthEnd ? "月末課程與費用確認" : "家教課程與費用確認")
    : "家教上課時間確認";
  const title = studentName + " · " + monthLabel + heading;
  const rowsPerCard = Math.max(12, Math.ceil(statement.rows.length / 5));
  const messages = [];
  const encoder = new TextEncoder();
  for (let start = 0; start < statement.rows.length; start += rowsPerCard) {
    const isFirst = start === 0;
    const sectionLabel = isMonthEnd ? "本月已完成課程" : "上課時間";
    const lessons = [t(isFirst ? sectionLabel : sectionLabel + "（續）", {
      size: "sm", color: C.deep, weight: "bold", margin: "md"
    })];
    for (const row of statement.rows.slice(start, start + rowsPerCard)) {
      lessons.push(sep("sm"), monthlyCardLesson(row, showFees));
    }
    const contents = {
      type: "bubble",
      size: "mega",
      header: b([
        t(isFirst ? heading : heading + " · 續", {size: "xs", color: C.deep}),
        t(studentName, {size: "xl", color: C.deep, weight: "bold", margin: "xs"}),
        t(monthLabel, {size: "sm", color: C.muted, margin: "xs"})
      ], {backgroundColor: "#E8F0E8", paddingAll: "17px"}),
      body: b(isFirst && showFees ? [monthlyCardSummary(statement), ...lessons] : lessons, {
        backgroundColor: C.cream, paddingAll: "15px"
      })
    };
    if (start + rowsPerCard >= statement.rows.length) {
      const prompt = showFees
        ? (isMonthEnd
          ? "請確認本月已完成課程與費用，確認後將提供匯款資訊（請於 " + monthlyDueDateLabel(statement.month) + " 前繳費）。"
          : "請確認本月課程與費用。")
        : "請確認以上上課時間是否有異動。";
      const footer = [t(prompt, {size: "xs", color: C.deep})];
      if (note) footer.push(t(note, {size: "sm", margin: "sm"}));
      footer.push(...actions.map((action, index) => ({
        type: "button", height: "sm", style: index === 0 ? "primary" : "secondary",
        ...(index === 0 ? {color: C.green} : {}), action
      })));
      contents.footer = b(footer, {backgroundColor: "#F1F4EE", paddingAll: "15px", spacing: "sm"});
    }
    if (encoder.encode(JSON.stringify(contents)).length > 30_000) return null;
    messages.push({type: "flex", altText: isFirst ? title : title + " · 課程明細（續）", contents});
  }
  return messages;
}
function monthlyFlowKey(env, id) {
  return "monthly:confirmation:" + teacherUid(env) + ":" + id;
}
// 發送一般文字訊息的確認按鈕不附帶 postback data。
// 因此維護每位家長待確認月結的索引；不憑使用者文字直接確認任意月份。
function monthlyVisibleIndexKey(env, userId, stage) {
  return 'monthly:visible-confirm:' + teacherUid(env) + ':' + userId + ':' + stage;
}
async function registerMonthlyVisibleFlow(env, flow, stage) {
  const kv=env.MONTHLY_BINDINGS;
  const key=monthlyVisibleIndexKey(env,flow.lineUserId,stage);
  const previous=await kv.get(key,'json');
  const entries=Array.isArray(previous?.entries)?previous.entries:[];
  const next=entries.filter(x=>x && x.id!==flow.id && typeof x.id==='string' && x.expiresAt>Date.now());
  next.push({id:flow.id,studentId:flow.studentId,month:flow.month,expiresAt:flow.expiresAt});
  // 兩位學生及重送月份均可能並存；資訊永遠以原 flow 為準。
  await kv.put(key,JSON.stringify({entries:next.slice(-20)}),{expirationTtl:MONTHLY_CONFIRM_TTL});
}
async function handleMonthlyVisibleText(event,env,textValue) {
  const startedAt=Date.now();
  const sender=getUserId(event);
  if(!sender || !env.MONTHLY_BINDINGS || !env.MONTHLY_ADMIN_KEY) return;
  const type=textValue.startsWith('需要調整課表')?'changes':textValue.startsWith('已確認金額')?'fees-ok':'times-ok';
  const stage=type==='changes'?'changes':type==='fees-ok'?'fees':'times';
  const respond=text=>reply(env,event.replyToken,{type:'text',text});
  const kv=env.MONTHLY_BINDINGS;
  try {
    const index=await kv.get(monthlyVisibleIndexKey(env,sender,stage),'json');
    const rows=(Array.isArray(index?.entries)?index.entries:[])
      .filter(row=>row && typeof row.id==='string' && row.expiresAt>Date.now())
      .slice(-20);
    // Parallel independent KV fetches. Avoid N sequential round trips for multiple statements.
    const fetched=await Promise.all(rows.map(row=>kv.get(monthlyFlowKey(env,row.id),'json')));
    const candidates=fetched.filter(flow=>flow && flow.lineUserId===sender && flow.expiresAt>Date.now());
    const states=await Promise.all(candidates.map(async flow=>{
      const key=monthlyFlowKey(env,flow.id);
      const [active,changes,transferSent,feesSent]=await Promise.all([
        kv.get(monthlyActiveFlowKey(flow)),kv.get(key+':changes'),
        kv.get(key+':transfer-sent'),kv.get(key+':fees-sent')
      ]);
      return {flow,active,changes,transferSent,feesSent};
    }));
    const possible=states.filter(({flow,active,changes,transferSent,feesSent})=>
      active===flow.id && !changes && !transferSent &&
      (type==='changes'?true:type==='times-ok'?!feesSent:!!feesSent)).map(x=>x.flow);
    let choices=possible;
    let loadedToken=null;
    let loadedWorkspace=null;
    const suffix=textValue.replace(/^(?:已確認(?:課表|金額)|需要調整課表)/,'').replace(/^[ ｜|]+/,'').trim();
    if(suffix || choices.length>1) {
      // Only load the full workspace when names are necessary for disambiguation.
      loadedToken=await firebaseAccessToken(env);
      const {workspace}=await loadMonthlyWorkspace(env,loadedToken);
      loadedWorkspace=workspace;
      if(suffix) choices=possible.filter(f=>{
        const student=workspace.students.find(s=>s.id===f.studentId);
        return suffix===student?.name || suffix===f.month || suffix===student?.name+' '+f.month;
      });
      if(choices.length>1) {
        const names=choices.map(f=>workspace.students.find(s=>s.id===f.studentId)?.name||'學生')
          .filter((v,i,a)=>a.indexOf(v)===i);
        return await respond('目前有多位學生或多個月份待處理，為避免操作錯誤，請改傳「'+(type==='changes'?'需要調整課表':stage==='times'?'已確認課表':'已確認金額')+' '+names[0]+'」，或請老師協助逐份處理。');
      }
    }
    if(choices.length===0) {
      const alreadyDone = states.some(({flow,active,changes,transferSent})=>
        active===flow.id && (changes || transferSent || (type==='times-ok' && flow.settlementTiming==='monthEnd'))
      );
      if(alreadyDone) return;
      return await respond('這份確認已過期或已完成，無法再操作。');
    }
    const flow=choices[0];
    const signature=await signMonthlyData(monthlyActionBody(flow,type),env.MONTHLY_ADMIN_KEY);
    await handleMonthlyConfirmation(event,env,'tf-monthly:'+flow.id+':'+type+':'+signature,{
      accessToken:loadedToken,
      workspace:loadedWorkspace
    });
    console.log('Monthly visible confirmation timing', {stage, elapsedMs:Date.now()-startedAt});
  } catch(error) {
    console.error('Visible monthly confirmation failed', {error:error?.name||'Error', stage, elapsedMs:Date.now()-startedAt});
    await respond('暫時無法核對月結確認，請稍後重試或聯絡老師。');
  }
}
function monthlyActiveFlowKey(flow) {
  return "monthly:confirmation-active:" + flow.teacherUid + ":" + flow.studentId + ":" + flow.month;
}
function monthlyHistoryPrefix(uid) {
  return "monthly:history:" + uid + ":";
}
async function archiveMonthlyStatement(env, flow, statement) {
  const order = String(9_999_999_999_999 - (flow.expiresAt - MONTHLY_CONFIRM_TTL * 1000)).padStart(13, "0");
  const key = monthlyHistoryPrefix(flow.teacherUid) + order + ":" + flow.id;
  if (await env.MONTHLY_BINDINGS.get(key)) return;
  await env.MONTHLY_BINDINGS.put(key, JSON.stringify({
    ...statement,
    sentAt: new Date().toISOString()
  }));
}
async function listMonthlyHistory(env, uid, cursor) {
  if (!env.MONTHLY_BINDINGS) return {records: [], nextCursor: ""};
  const kv = env.MONTHLY_BINDINGS;
  const page = await kv.list({prefix: monthlyHistoryPrefix(uid), limit: 20, ...(cursor ? {cursor} : {})});
  const records = await Promise.all(page.keys.map(key => kv.get(key.name, "json")));
  return {records: records.filter(Boolean), nextCursor: page.list_complete ? "" : page.cursor};
}
function monthlyActionBody(flow, action) {
  return JSON.stringify([flow.id, flow.teacherUid, flow.lineUserId, flow.scheduleDigest, action]);
}
async function monthlyCardActions(flow, secret, showFees) {
  // type=message 才是真正送出家長文字訊息，官方帳號管理後台能看到。
  const isMonthEnd = flow?.settlementTiming === "monthEnd";
  const confirm = {
    type: "message",
    label: showFees ? (isMonthEnd ? "確認" : "確認課程與費用") : "時間正確",
    text: showFees ? "已確認金額" : "已確認課表"
  };
  if (isMonthEnd && showFees) {
    return [confirm];
  }
  // Message action: both parent and teacher can see the actual message in LINE chat.
  // The incoming text still resolves to the active signed monthly flow server-side.
  const change = {type: "message", label: "有異動", text: "需要調整課表"};
  return [confirm, change];
}
async function monthlyDigest(value) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}
function monthlyHex(bytes) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}
async function monthlyStatementDigest(statement) {
  return monthlyHex(await monthlyDigest(JSON.stringify(statement)));
}
async function monthlyStageRetryKey(flowId, stage) {
  const bytes = (await monthlyDigest("tutorflow:" + flowId + ":" + stage)).slice(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = monthlyHex(bytes);
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}
async function sendMonthlyCards(env, userId, messages, retryKey, {validate = true} = {}) {
  // Teacher-initiated, newly built monthly statements keep the preflight validation.
  // Confirmation follow-ups are built from the same verified templates: the LINE Push
  // endpoint validates them itself, so a separate validation HTTP request is redundant.
  if (validate) {
    const checked = await fetch("https://api.line.me/v2/bot/message/validate/push", {
      method: "POST",
      headers: {Authorization: "Bearer " + env.LINE_CHANNEL_ACCESS_TOKEN, "Content-Type": "application/json"},
      body: JSON.stringify({messages}),
      redirect: "manual"
    });
    if (!checked.ok) throw Object.assign(new Error("Invalid LINE message"), {
      code: "line-validation-failed", upstreamStatus: checked.status
    });
  }
  return pushMessage(env, userId, messages, retryKey);
}
async function sendMonthlyStatement(env, secret, statement, revision, {ticket, note}, accessToken, workspace, corsHeaders = {}) {
  const replyJson = (body, status = 200) => jsonReply(body, status, corsHeaders);
  if (!env.LINE_CHANNEL_ACCESS_TOKEN) return replyJson({error: "Worker 尚未設定 LINE 傳送憑證。"}, 503);
  if (ticket.expiresAt <= Date.now()) return replyJson({error: "預覽已逾時，請重新預覽後再送出。"}, 409);
  if (!statement.rows.length) {
    return replyJson({
      error: statement.settlementTiming === "monthEnd" ? "本月沒有已完成的課程。" : "本月沒有可寄送的課程。"
    }, 422);
  }
  let binding;
  try {
    binding = await getBoundParent(env, statement.studentId, accessToken, workspace);
  } catch {
    return replyJson({error: "暫時無法核對家長綁定。請稍後再試。"}, 502);
  }
  if (!binding || !await validSignature(monthlyTicketBody(binding, statement, revision, ticket), ticket.signature, secret)) {
    return replyJson({error: "課程資料或收件家長已改變。請重新預覽及核對收件人。"}, 409);
  }
  try {
    const isMonthEnd = statement.settlementTiming === "monthEnd";
    const flowKey = monthlyFlowKey(env, ticket.retryKey);
    const scheduleDigest = await monthlyStatementDigest(statement);
    const kv = env.MONTHLY_BINDINGS;
    const existing = await kv.get(flowKey, "json");
    if (existing && (existing.scheduleDigest !== scheduleDigest || existing.lineUserId !== binding.lineUserId ||
        existing.boundAt !== binding.boundAt)) {
      return replyJson({error: "課程或家長綁定已更新，請重新預覽。"}, 409);
    }
    const flow = existing || {
      id: ticket.retryKey,
      teacherUid: binding.teacherUid,
      studentId: statement.studentId,
      month: statement.month,
      settlementTiming: statement.settlementTiming,
      lineUserId: binding.lineUserId,
      boundAt: binding.boundAt,
      scheduleDigest,
      expiresAt: Date.now() + MONTHLY_CONFIRM_TTL * 1000
    };
    const activeKey = monthlyActiveFlowKey(flow);
    const active = await kv.get(activeKey);
    if (existing && active && active !== flow.id) {
      return replyJson({error: "已有新版月結通知送出。請重新預覽。"}, 409);
    }
    const actions = await monthlyCardActions(flow, secret, isMonthEnd);
    const messages = buildMonthlyStatementFlex(statement, {showFees: isMonthEnd, actions, note: note.trim()});
    if (!messages) return replyJson({error: "本月課程明細超過 LINE Flex 卡片容量。"}, 422);
    if (!existing) {
      await kv.put(flowKey, JSON.stringify(flow), {expirationTtl: MONTHLY_CONFIRM_TTL});
    }
    if (active !== flow.id) {
      await kv.put(activeKey, flow.id, {expirationTtl: MONTHLY_CONFIRM_TTL});
    }
    const alreadyAccepted = await sendMonthlyCards(env, binding.lineUserId, messages, ticket.retryKey);
    if (isMonthEnd) {
      await archiveMonthlyStatement(env, flow, statement);
      await kv.put(flowKey + ":fees-sent", "1", {expirationTtl: MONTHLY_CONFIRM_TTL});
      await registerMonthlyVisibleFlow(env, flow, "fees");
      await registerMonthlyVisibleFlow(env, flow, "changes");
      await teacherLog(env, flow, statement, "等待費用確認");
    } else {
      await registerMonthlyVisibleFlow(env, flow, "times");
      await registerMonthlyVisibleFlow(env, flow, "changes");
      await teacherLog(env, flow, statement, "等待時間確認");
    }
    return replyJson({accepted: true, alreadyAccepted, settlementTiming: statement.settlementTiming});
  } catch (error) {
    console.error("Monthly LINE push failed", {code: error.code || "network-error", status: error.upstreamStatus || null});
    if (error.code === "line-validation-failed") {
      return replyJson({error: "LINE 未通過卡片驗證（HTTP " + error.upstreamStatus + "）。"}, 502);
    }
    return replyJson({error: "目前無法確認 LINE 是否已受理。請在此預覽使用同一個送出按鈕重試。"}, 502);
  }
}
async function handleMonthlyConfirmation(event, env, data, preloaded = null) {
  const match = MONTHLY_CONFIRM_ACTION.exec(data);
  const sender = getUserId(event);
  if (!match || !sender || !env.MONTHLY_BINDINGS || !env.MONTHLY_ADMIN_KEY) return;
  const [, id, action, signature] = match;
  const message = text => reply(env, event.replyToken, {type: "text", text});
  try {
    const key = monthlyFlowKey(env, id);
    const flow = await env.MONTHLY_BINDINGS.get(key, "json");
    if (!flow || flow.expiresAt <= Date.now()) {
      return await message("這份確認暫時無法讀取或已過期。請稍後重試，或請老師重新傳送。");
    }
    if (flow.lineUserId !== sender || !await validSignature(monthlyActionBody(flow, action), signature, env.MONTHLY_ADMIN_KEY)) return;
    const accessToken = preloaded?.accessToken || await firebaseAccessToken(env);
    const workspace = (preloaded?.workspace && flow.teacherUid === teacherUid(env))
      ? preloaded.workspace
      : (await loadMonthlyWorkspace(env, accessToken, flow.teacherUid)).workspace;
    const binding = await getBoundParent(env, flow.studentId, accessToken, workspace);
    if (!binding || binding.lineUserId !== sender || binding.boundAt !== flow.boundAt) {
      return await message("這份確認的家長綁定已更新，請老師重新傳送。");
    }
    const kv = env.MONTHLY_BINDINGS;
    const activeKey = monthlyActiveFlowKey(flow);
    const active = await kv.get(activeKey);
    if (active !== flow.id) {
      return await message(active ? "這份確認已更新，請使用老師最新傳送的卡片。" : "這份確認暫時無法讀取，請稍後再試。");
    }
    // Once completed, ignore old buttons silently.
    if (await kv.get(key + ":transfer-sent")) return;
    if (action === "changes") {
      // Only the first changes request should produce a reply and status update.
      if (await kv.get(key + ":changes")) return;
      await kv.put(key + ":changes", "1", {expirationTtl: MONTHLY_CONFIRM_TTL});
      await teacherLogStatus(env, flow, "需要異動");
      return await message(
        flow.settlementTiming === "monthEnd"
          ? "收到，請直接回覆需要核對或調整的課程日期與內容。老師確認後會重新傳送。"
          : "收到，請直接回覆需要調整的上課日期，以及方便的時間。老師核對後會重新傳送。"
      );
    }
    const [changesBefore, activeBefore, feeAlreadySent, transferAlreadySent] = await Promise.all([
      kv.get(key + ":changes"), kv.get(activeKey),
      kv.get(key + ":fees-sent"), kv.get(key + ":transfer-sent")
    ]);
    if (changesBefore || transferAlreadySent) return;
    if (activeBefore !== flow.id) {
      return await message("這份確認已更新，請使用老師最新傳送的卡片。");
    }
    if (action === "times-ok" && feeAlreadySent) return;
    // Reject fee confirmation unless this flow has already sent the fee card.
    if (action === "fees-ok" && !feeAlreadySent) return;
    const statement = tutorFlowStudentMonth(workspace, flow.studentId, flow.month);
    if (!workspace.students.some(student => student.id === flow.studentId)) {
      return await message("這位學生已從月結名單移除，請與老師聯繫。");
    }
    if (await monthlyStatementDigest(statement) !== flow.scheduleDigest) {
      return await message("老師已更新本月的課程或費用，請等老師傳送新版後再確認。");
    }
    const isFeeConfirmation = action === "fees-ok";
    const isMonthEnd = statement.settlementTiming === "monthEnd" || flow.settlementTiming === "monthEnd";
    let messages;
    if (isFeeConfirmation) {
      const instructions = String(env.MONTHLY_TRANSFER_INSTRUCTIONS || "").trim().slice(0, 700);
      const total = Math.round(statement.totals.amount);
      const dueLine = isMonthEnd ? "請於 " + monthlyDueDateLabel(flow.month) + " 前完成繳費。" : null;
      const text = total > 0
        ? [
            flow.month + " 課程與費用已確認",
            "請轉帳 " + monthlyCardMoney(total) + "。",
            ...(dueLine ? [dueLine] : []),
            instructions || "請依老師提供的帳戶資訊轉帳。",
            "轉帳後請回覆告知老師。"
          ].join("\n")
        : "課程與費用已確認。這期顯示 " + monthlyCardMoney(total) + "，如有疑問請與老師核對。";
      messages = [{type: "text", text}];
    } else {
      const actions = await monthlyCardActions(flow, env.MONTHLY_ADMIN_KEY, true);
      messages = buildMonthlyStatementFlex(statement, {showFees: true, actions});
      if (!messages) return await message("本月明細較多，請老師協助確認課程與費用。");
    }
    const stage = isFeeConfirmation ? "transfer-sent" : "fees-sent";
    if (await kv.get(key + ":changes")) return;
    // A second click after the stage was sent must not send a second notification.
    if (await kv.get(key + ":" + stage)) return;
    const retryKey = await monthlyStageRetryKey(flow.id, stage);
    const pushStartedAt=Date.now();
    await sendMonthlyCards(env, sender, messages, retryKey, {validate: false});
    console.log('Monthly confirmation next-step push', {stage, elapsedMs:Date.now()-pushStartedAt});
    if (!isFeeConfirmation) await archiveMonthlyStatement(env, flow, statement);
    await kv.put(key + ":" + stage, "1", {expirationTtl: MONTHLY_CONFIRM_TTL});
    if(!isFeeConfirmation) {
      await registerMonthlyVisibleFlow(env,flow,'fees');
      await registerMonthlyVisibleFlow(env,flow,'changes');
    }
    await teacherLogStatus(env, flow, isFeeConfirmation ? "費用已確認・轉帳提醒已發送" : "時間已確認・等待費用確認");
  } catch (error) {
    console.error("Monthly confirmation failed", {code: error.code || "backend-error", status: error.upstreamStatus || null});
    await message("目前無法完成確認。請點原本的按鈕重試，或直接聯繫老師。");
  }
}
function describeMonthlyError(error, stage) {
  stage = error.stage || stage;
  let code = error.code || "backend-error";
  let upstreamStatus = error.upstreamStatus || null;
  let reason = "請稍後重試，若仍失敗請核對 Cloudflare Logs 的錯誤階段。";
  if (stage === "老師 UID 設定") {
    code = "invalid-teacher-uid";
    reason = "請核對 Worker 的 TUTORFLOW_TEACHER_UID。";
  } else if (stage === "Firebase OAuth") {
    const rejected = error.message?.match(/^Google OAuth failed: (\d{3})$/);
    if (rejected) upstreamStatus = Number(rejected[1]);
    code = error.message === "Firebase project mismatch" ? "firebase-project-mismatch" : "firebase-oauth-failed";
    reason = code === "firebase-project-mismatch"
      ? "FIREBASE_SERVICE_ACCOUNT 的專案與 Worker 的 Firebase 專案不一致。"
      : "請確認 FIREBASE_SERVICE_ACCOUNT 是有效的服務帳戶 JSON，且金鑰仍有效。";
  } else if (upstreamStatus === 403 || code === "PERMISSION_DENIED") {
    reason = stage === "Firestore 學生索引"
      ? "請確認服務帳戶的 Google Cloud IAM 有 datastore.entities.get 及 datastore.entities.list。"
      : "請確認服務帳戶的 Google Cloud IAM 有 datastore.entities.get。";
  } else if (upstreamStatus === 401 || code === "UNAUTHENTICATED") {
    reason = "Firestore 未接受 OAuth 憑證。請確認服務帳戶仍有效。";
  } else if (upstreamStatus === 404 || code === "NOT_FOUND") {
    reason = "請核對 Firebase 專案與 Firestore 資料庫 ID。";
  } else if (code === "FAILED_PRECONDITION") {
    reason = "Firestore 尚未符合查詢的前置條件。請核對資料庫及索引設定。";
  } else if (code === "firestore-unexpected-redirect") {
    reason = "Firestore 回傳重新導向，請核對 Firebase 專案與資料庫設定。";
  } else if (code === "missing-chunk" || code === "invalid-chunk" || code === "invalid-workspace" ||
             code === "invalid-course") {
    reason = error.message;
  } else if (error.name === "TimeoutError" || error.name === "AbortError") {
    code = "fetch-timeout";
    reason = "Firestore 回應逾時，請稍後重試。";
  } else if (code === "firestore-connection-failed" || code === "backend-error") {
    const runtimeMessage = String(error.message || error.name || "")
      .replace(/-----BEGIN[^-]+-----[\s\S]*/i, "[憑證已隱藏]")
      .replace(/https?:\/\/[^\s"'<>]+/gi, "[網址已隱藏]")
      .replace(/[^\s"'<>]+@[^\s"'<>]+/g, "[信箱已隱藏]")
      .replace(/\bBearer\s+\S+/gi, "Bearer [已隱藏]")
      .replace(/[A-Za-z0-9_+/-]{25,}={0,2}/g, "[已隱藏]")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 200);
    reason = (code === "firestore-connection-failed"
      ? "Worker 未收到 Firestore HTTP 回應。"
      : "Worker 處理 Firestore 查詢時出錯。") + (runtimeMessage ? " 執行錯誤：" + runtimeMessage : "");
  }
  return {stage, code, upstreamStatus, reason};
}
async function readMonthlyFirestoreRows(response, stage) {
  const rows = await response.json().catch(() => null);
  const problem = Array.isArray(rows) ? rows.find(row => row?.error)?.error : rows?.error;
  if (!response.ok || problem) {
    const code = typeof problem?.status === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(problem.status)
      ? problem.status : "firestore-read-failed";
    throw Object.assign(new Error("Firestore 讀取失敗。"), {
      code, stage, upstreamStatus: !response.ok ? response.status : Number(problem?.code) || null
    });
  }
  if (!Array.isArray(rows)) {
    throw Object.assign(new Error("Firestore 回傳格式不正確。"), {code: "invalid-response", stage});
  }
  return rows;
}
async function monthlyFirestorePost(endpoint, accessToken, body, stage, fetcher = fetch) {
  let response;
  try {
    response = await fetcher(endpoint, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + accessToken,
        "Content-Type": "application/json",
        "Cache-Control": "no-store"
      },
      body: JSON.stringify(body),
      redirect: "manual"
    });
  } catch (error) {
    throw Object.assign(new Error(error.message || "Firestore connection failed"), {
      name: error.name,
      code: "firestore-connection-failed",
      stage
    });
  }
  if (response.status >= 300 && response.status < 400) {
    throw Object.assign(new Error("Firestore returned an unexpected redirect"), {
      code: "firestore-unexpected-redirect", stage, upstreamStatus: response.status
    });
  }
  return readMonthlyFirestoreRows(response, stage);
}
async function listMonthlyStudents(env, uid, accessToken) {
  const endpoint = firestoreBase(env) + "/teachers/" + encodeURIComponent(uid) + ":runQuery";
  const rows = await monthlyFirestorePost(endpoint, accessToken, {
    structuredQuery: {
      from: [{collectionId: "studentBindingIndex"}],
      select: {fields: [{fieldPath: "name"}]},
      where: {fieldFilter: {field: {fieldPath: "active"}, op: "EQUAL", value: {booleanValue: true}}}
    }
  }, "Firestore 學生索引");
  const students = [];
  for (const row of rows) {
    const document = row?.document;
    const name = document?.fields?.name?.stringValue;
    const id = document?.name?.split("/").at(-1);
    if (id && typeof name === "string") students.push({id, name});
  }
  return students.sort((a, b) => a.name.localeCompare(b.name, "zh-Hant") || a.id.localeCompare(b.id));
}
function monthlyAdminPage() {
  const nonce = crypto.randomUUID();
  const html = `<!doctype html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>TutorFlow 月結管理</title>
<style nonce="${nonce}">
:root{font-family:ui-sans-serif,system-ui,-apple-system,"Noto Sans TC",sans-serif;color:#283b32;background:#f6f8f5;color-scheme:light}
*{box-sizing:border-box}body{margin:0;min-height:100vh}
main{width:min(100% - 36px,980px);margin:0 auto;padding:36px 0 70px}
.hero{background:linear-gradient(120deg,#215b45,#3b8066);color:white;border-radius:24px;padding:28px 32px;margin-bottom:24px;box-shadow:0 12px 28px #163c2715}
.hero small{letter-spacing:.14em;opacity:.76;font-size:12px;font-weight:700}.hero h1{font-size:clamp(22px,4vw,30px);color:white;margin:8px 0 10px}.hero p{margin:0;color:#e3f0e8;font-size:14px}
.hero a{color:#fff;text-underline-offset:4px}
h1,h2{margin:0;color:#254937}h2{font-size:18px;letter-spacing:-.02em}
.card{background:#fff;border:1px solid #e5ece5;border-radius:20px;padding:clamp(18px,3.5vw,30px);margin-top:16px;box-shadow:0 4px 20px #223b2a08}
.controls{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,200px),1fr));gap:14px;align-items:end;margin-top:12px}
label{display:block;font-weight:650;font-size:13px;color:#4c6556;margin:0 0 8px}
input,select,button,textarea{font:inherit}input,select,button{min-height:46px;width:100%;border-radius:12px}
input,select{padding:10px 13px;border:1px solid #cfded1;background:#fff;color:#243a2d;outline-color:#39755a}
button{border:0;background:#286b4e;color:white;font-weight:700;padding:10px 16px;cursor:pointer;transition:background .15s,transform .1s}
button:hover:not(:disabled){background:#194d39}button:active:not(:disabled){transform:scale(.99)}button:disabled{opacity:.5;cursor:default}
:focus-visible{outline:3px solid #72ab85;outline-offset:2px}
.status{font-size:13px;line-height:1.6;min-height:1.3em;margin:13px 0 0;color:#627a67}.status[data-error]{color:#a13b31}
dl{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin:20px 0}dl div{background:#f0f6f0;border-radius:14px;padding:15px 16px;min-width:0}dt{font-size:12px;color:#617365}dd{margin:6px 0 0;font-size:clamp(17px,2.5vw,24px);font-weight:750;color:#23543d;overflow-wrap:anywhere}
ol{list-style:none;margin:0;padding:0}li{display:grid;grid-template-columns:1fr auto;align-items:center;gap:6px 16px;padding:13px 0;border-top:1px solid #eef1ed}li strong,li small{display:block;line-height:1.6}li strong{font-size:14px}li small{color:#87968b}
.send-panel{margin-top:22px;padding-top:20px;border-top:1px solid #e5ece7}.send-panel p{font-size:14px;line-height:1.6;color:#687969}.send-panel form{display:grid;gap:12px;margin-top:14px}.send-panel textarea{width:100%;min-height:74px;padding:12px;border:1px solid #cdddcf;border-radius:12px;resize:vertical}.confirm-recipient{display:flex;align-items:center;gap:8px;margin:0;font-weight:500}.confirm-recipient input{width:19px;height:19px;min-height:19px;margin:0}.history-button{width:auto;margin-top:12px;background:#e8f2eb;color:#23543d}.history-button:hover:not(:disabled){background:#d7e9db}.history-list details{padding:15px 0;border-top:1px solid #edf1ed}.history-list summary{cursor:pointer;color:#285641;font-weight:700}.history-list ol{margin-top:10px}
[hidden]{display:none!important}@media(max-width:560px){main{width:min(100% - 22px,980px);padding-top:12px}.hero{padding:22px 20px;border-radius:18px}dl{grid-template-columns:1fr 1fr}dl div:first-child{grid-column:span 2}.card{border-radius:16px}li{grid-template-columns:1fr auto}}
</style>
</head>
<body>
<main>
  <header class="hero"><small>NAMI 家教 · TEACHER DESK</small><h1>教師管理中心</h1><p>課務月結、LINE 通知與收款安排　·　<a href="/admin/teacher">教師 LINE 綁定</a>　·　<a href="/admin/parent-richmenu">家長選單設定</a></p></header>
  <section class="card" aria-label="選擇月結資料"><h2>月結工作台</h2>
    <form id="unlock" class="controls" autocomplete="off">
      <div><label for="key">月結管理密鑰</label><input id="key" type="password" required maxlength="512" autocomplete="off"></div>
      <button id="load" type="submit">載入學生</button>
    </form>
    <form id="filters" class="controls" hidden>
      <div><label for="student">學生</label><select id="student" required></select></div>
      <div><label for="month">月份</label><input id="month" type="month" required placeholder="YYYY-MM"></div>
      <button id="preview" type="submit">預覽課程與費用</button>
    </form>
    <p id="status" class="status" role="status"></p>
    <button id="history-button" class="history-button" type="button" hidden>查看月結紀錄</button>
  </section>
  <section id="result" class="card" aria-labelledby="summary" hidden>
    <h2 id="summary"></h2>
    <dl id="totals"></dl>
    <ol id="rows"></ol>
    <div class="send-panel">
      <h2 id="send-title">傳送時間確認</h2>
      <p id="send-desc">家長先確認時間，再確認正式費用。兩次都確認後，LINE 才會顯示轉帳提醒。</p>
      <p id="recipient" class="status"></p>
      <form id="send-form" hidden>
        <div><label for="send-note">卡片備註（選填）</label><textarea id="send-note" maxlength="200"></textarea></div>
        <label class="confirm-recipient"><input id="confirm-recipient" type="checkbox" required>我已核對這是該學生的家長</label>
        <button id="send" type="submit">送出 LINE 時間確認</button>
      </form>
      <p id="send-status" class="status" role="status" hidden></p>
    </div>
  </section>
  <section id="history" class="card" aria-labelledby="history-title" hidden>
    <h2 id="history-title">歷史月結紀錄</h2>
    <p id="history-status" class="status" role="status"></p>
    <div id="history-list" class="history-list"></div>
    <button id="history-more" class="history-button" type="button" hidden>載入更早的紀錄</button>
  </section>
</main>
<script nonce="${nonce}">
const byId = id => document.getElementById(id);
const key = byId("key");
const student = byId("student");
const month = byId("month");
const filters = byId("filters");
const result = byId("result");
const preview = byId("preview");
const sendForm = byId("send-form");
const sendNote = byId("send-note");
const confirmRecipient = byId("confirm-recipient");
const sendButton = byId("send");
const formatter = new Intl.NumberFormat("zh-TW", {style:"currency", currency:"TWD", maximumFractionDigits:0});
const hours = new Intl.NumberFormat("zh-TW", {maximumFractionDigits:2});
const today = new Intl.DateTimeFormat("en", {timeZone:"Asia/Taipei", year:"numeric", month:"2-digit"}).formatToParts();
const currentMonth = today.find(part => part.type === "year").value + "-" + today.find(part => part.type === "month").value;
const nextMonthDate = new Date(currentMonth + "-01T00:00:00Z");
nextMonthDate.setUTCMonth(nextMonthDate.getUTCMonth() + 1);
const nextMonth = nextMonthDate.toISOString().slice(0, 7);
month.value = currentMonth;
let studentTimings = new Map();
let generation = 0;
let pendingSend = null;
let historyCursor = "";
let historyVersion = 0;
function status(message, error = false) {
  const node = byId("status");
  node.textContent = message;
  node.toggleAttribute("data-error", error);
}
function clearPreview() {
  result.hidden = true;
  pendingSend = null;
  sendForm.hidden = true;
  sendForm.reset();
  sendNote.readOnly = false;
  sendButton.disabled = false;
  byId("recipient").textContent = "";
  byId("send-status").hidden = true;
  byId("summary").textContent = "";
  byId("totals").replaceChildren();
  byId("rows").replaceChildren();
}
async function requestMonthly(path, selection) {
  const headers = {Authorization:"Bearer " + key.value};
  if (selection) headers["Content-Type"] = "application/json";
  const response = await fetch(path, {
    method:selection ? "POST" : "GET", headers,
    body:selection ? JSON.stringify(selection) : undefined, cache:"no-store"
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || "目前無法取得資料。");
  return body;
}
key.addEventListener("input", () => {
  generation++;
  historyVersion++;
  studentTimings = new Map();
  filters.hidden = true;
  byId("history-button").hidden = true;
  byId("history").hidden = true;
  byId("history-list").replaceChildren();
  student.replaceChildren();
  clearPreview();
  status("");
});
byId("unlock").addEventListener("submit", async event => {
  event.preventDefault();
  const requestGeneration = ++generation;
  byId("load").disabled = true;
  filters.hidden = true;
  clearPreview();
  status("正在載入學生…");
  try {
    const {students} = await requestMonthly("/admin/monthly-students");
    if (requestGeneration !== generation) return;
    studentTimings = new Map(students.map(item => [item.id, item.settlementTiming || "monthStart"]));
    const counts = new Map();
    for (const item of students) counts.set(item.name, (counts.get(item.name) || 0) + 1);
    student.replaceChildren(new Option("選擇學生", ""), ...students.map(item => {
      const label = (counts.get(item.name) > 1 ? item.name + " · " + item.id : item.name) +
        (item.settlementTiming === "monthEnd" ? "（月末月結）" : "");
      return new Option(label, item.id);
    }));
    filters.hidden = students.length === 0;
    byId("history-button").hidden = false;
    status(students.length ? "" : "目前沒有學生索引。請先在 TutorFlow 同步學生索引。");
  } catch (error) {
    if (requestGeneration === generation) status(error.message, true);
  } finally {
    byId("load").disabled = false;
  }
});
async function loadHistory(reset) {
  const run = ++historyVersion;
  const more = byId("history-more");
  const output = byId("history-list");
  const statusNode = byId("history-status");
  if (reset) {
    historyCursor = "";
    output.replaceChildren();
  }
  byId("history").hidden = false;
  more.hidden = true;
  statusNode.textContent = "正在載入月結紀錄…";
  try {
    const page = await requestMonthly("/admin/monthly-history" +
      (historyCursor ? "?cursor=" + encodeURIComponent(historyCursor) : ""));
    if (run !== historyVersion) return;
    for (const record of page.records) {
      const entry = document.createElement("details");
      const title = document.createElement("summary");
      const rows = document.createElement("ol");
      title.textContent = record.month + " · " + record.studentName + " · " + formatter.format(record.totals.amount);
      for (const row of record.rows) {
        const line = document.createElement("li");
        const time = document.createElement("span");
        const amount = document.createElement("strong");
        time.textContent = row.date + " · " + row.start + "–" + row.end;
        amount.textContent = formatter.format(row.amount);
        line.append(time, amount);
        rows.append(line);
      }
      entry.append(title, rows);
      output.append(entry);
    }
    historyCursor = page.nextCursor;
    more.hidden = !historyCursor;
    statusNode.textContent = output.childElementCount ? "" : "目前沒有已留存的正式費用卡。";
  } catch (error) {
    if (run === historyVersion) {
      statusNode.textContent = error.message;
      more.hidden = !historyCursor;
    }
  }
}
byId("history-button").onclick = () => loadHistory(true);
byId("history-more").onclick = () => loadHistory(false);
student.addEventListener("change", () => {
  if (student.value) {
    month.value = studentTimings.get(student.value) === "monthEnd" ? currentMonth : nextMonth;
  }
});
filters.addEventListener("change", () => {
  generation++;
  clearPreview();
  status("");
});
filters.addEventListener("submit", async event => {
  event.preventDefault();
  const requestGeneration = ++generation;
  clearPreview();
  preview.disabled = true;
  status("正在讀取月結資料…");
  try {
    const data = await requestMonthly("/admin/monthly-preview", {studentId:student.value, month:month.value});
    if (requestGeneration !== generation) return;
    const isMonthEnd = data.settlementTiming === "monthEnd";
    const totals = data.totals;
    const headings = [
      ["本月課程費用", formatter.format(totals.amount)],
      ["課程數", data.rows.length + " 堂"],
      ["總時數", hours.format(totals.hours) + " 小時"]
    ];
    byId("summary").textContent = data.studentName + " · " + data.month + (isMonthEnd ? "（月末月結・僅已完成）" : "");
    for (const [label, value] of headings) {
      const box = document.createElement("div");
      const term = document.createElement("dt");
      const amount = document.createElement("dd");
      term.textContent = label;
      amount.textContent = value;
      box.append(term, amount);
      byId("totals").append(box);
    }
    for (const row of data.rows) {
      const item = document.createElement("li");
      const details = document.createElement("div");
      const time = document.createElement("strong");
      const state = document.createElement("small");
      const money = document.createElement("strong");
      time.textContent = row.date + " · " + row.start + "–" + row.end;
      state.textContent = hours.format(row.hours) + " 小時";
      money.textContent = formatter.format(row.amount);
      details.append(time, state);
      item.append(details, money);
      byId("rows").append(item);
    }
    byId("send-title").textContent = isMonthEnd ? "傳送月末課程與費用確認" : "傳送時間確認";
    byId("send-desc").textContent = isMonthEnd
      ? "月末月結僅計算已完成課程。送出後會直接傳送時間與金額確認卡，家長確認後即顯示匯款資訊（次月 5 日前繳費）。"
      : "家長先確認時間，再確認正式費用。兩次都確認後，LINE 才會顯示轉帳提醒。";
    sendButton.textContent = isMonthEnd ? "送出 LINE 課程與費用確認" : "送出 LINE 時間確認";
    if (data.recipient?.ticket) {
      pendingSend = {studentId: data.studentId, studentName: data.studentName, month: data.month,
        settlementTiming: data.settlementTiming, recipientName: data.recipient.displayName, ticket: data.recipient.ticket};
      byId("recipient").textContent = "LINE 收件人：" + pendingSend.recipientName;
      sendForm.hidden = false;
    } else {
      byId("recipient").textContent = data.recipient?.message || "目前無法確認已綁定的家長。";
    }
    result.hidden = false;
    status(data.rows.length ? "" : (isMonthEnd ? "這個月份沒有已完成的課程。" : "這個月份沒有可列出的課程。"));
  } catch (error) {
    if (requestGeneration === generation) status(error.message, true);
  } finally {
    preview.disabled = false;
  }
});
sendForm.addEventListener("submit", async event => {
  event.preventDefault();
  const draft = pendingSend;
  if (!draft || !confirmRecipient.checked || sendButton.disabled) return;
  const isMonthEnd = draft.settlementTiming === "monthEnd";
  if (!confirm(isMonthEnd
    ? "將「" + draft.studentName + "」的 " + draft.month + " 已完成課程與費用確認卡傳給 " + draft.recipientName + "（次月 5 日前繳費）。確定送出？"
    : "將「" + draft.studentName + "」的 " + draft.month + " 上課時間傳給 " + draft.recipientName + "。確定送出？")) return;
  const message = byId("send-status");
  message.hidden = false;
  message.removeAttribute("data-error");
  message.textContent = isMonthEnd ? "正在送出 LINE 月末課程與費用確認…" : "正在送出 LINE 時間確認…";
  sendNote.readOnly = true;
  sendButton.disabled = true;
  try {
    const reply = await requestMonthly("/admin/monthly-send", {
      studentId: draft.studentId, month: draft.month, ticket: draft.ticket, note: sendNote.value, confirmed: true
    });
    if (pendingSend !== draft) return;
    if (!reply.accepted) throw new Error("無法確認 LINE 是否已受理。");
    pendingSend = null;
    sendForm.hidden = true;
    message.textContent = reply.alreadyAccepted
      ? (isMonthEnd ? "LINE 先前已受理這份月末課程與費用確認。" : "LINE 先前已受理這份時間確認。")
      : (isMonthEnd ? "LINE 已受理月末課程與費用確認，等待家長確認後顯示匯款資訊。" : "LINE 已受理時間確認，等待家長回覆。");
  } catch (error) {
    if (pendingSend !== draft) return;
    message.setAttribute("data-error", "");
    message.textContent = error.message;
    sendButton.disabled = false;
  }
});
</script>
</body>
</html>`;
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'none'; script-src 'nonce-" + nonce +
        "'; style-src 'nonce-" + nonce + "'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"
    }
  });
}
// Imports are not required. Pass the OAuth access token from your existing Worker.
const TUTORFLOW_MAX_CHUNKS = 32;
function tutorFlowError(code, message) {
  return Object.assign(new Error(message), {code});
}
function parseTutorFlowHead(row, name) {
  if (row?.missing === name) {
    throw tutorFlowError('workspace-not-found', '找不到老師的工作區。');
  }
  const document = row?.found;
  const fields = document?.fields;
  const revision = Number(fields?.revision?.integerValue);
  const chunkCount = Number(fields?.chunkCount?.integerValue);
  if (document?.name !== name || !document.updateTime ||
      Number(fields?.version?.integerValue) !== 1 ||
      !Number.isSafeInteger(revision) || revision < 1 ||
      !Number.isInteger(chunkCount) || chunkCount < 1 || chunkCount > TUTORFLOW_MAX_CHUNKS) {
    throw tutorFlowError('invalid-workspace', '工作區 head 的格式或分塊數有誤。');
  }
  return {
    revision, chunkCount, updateTime: document.updateTime,
    mutationId: fields.mutationId?.stringValue ?? ''
  };
}
function decodeTutorFlowChunks(rows, names) {
  const payloadByName = new Map(rows.filter(row => row.found).map(row => [
    row.found.name, row.found.fields?.payload?.stringValue
  ]));
  const decoder = new TextDecoder('utf-8', {fatal: true});
  let json = '';
  for (const [index, name] of names.entries()) {
    const payload = payloadByName.get(name);
    if (typeof payload !== 'string' || !payload) {
      throw tutorFlowError('missing-chunk', '工作區缺少分塊 ' + index + ' 的 payload。');
    }
    try {
      // Each payload has its own Base64 encoding and padding. Decode bytes first.
      const bytes = Uint8Array.from(atob(payload), char => char.charCodeAt(0));
      json += decoder.decode(bytes, {stream: true});
    } catch {
      throw tutorFlowError('invalid-chunk', '工作區分塊 ' + index + ' 無法解碼。');
    }
  }
  let workspace;
  try {
    json += decoder.decode();
    workspace = JSON.parse(json);
  } catch {
    throw tutorFlowError('invalid-workspace', '分塊合併後的工作區無法解析。');
  }
  if (!Array.isArray(workspace?.students) || !Array.isArray(workspace?.courses)) {
    throw tutorFlowError('invalid-workspace', '工作區缺少 students 或 courses 陣列。');
  }
  return workspace;
}
// Server-side only. Resolve teacherUid from your authorized teacher session.
async function loadTutorFlowWorkspace({
  accessToken, teacherUid, projectId = 'turtorflow', databaseId = '(default)', fetcher = fetch
}) {
  if (typeof teacherUid !== 'string' || !/^[^/\s]{1,128}$/.test(teacherUid) ||
      /^(__.*__|\.{1,2})$/.test(teacherUid) || !accessToken) {
    throw tutorFlowError('invalid-argument', '缺少受授權的老師 UID 或 OAuth access token。');
  }
  const resource = 'projects/' + projectId + '/databases/' + databaseId;
  const headName = resource + '/documents/teachers/' + teacherUid + '/workspace/head';
  const endpoint = 'https://firestore.googleapis.com/v1/projects/' + encodeURIComponent(projectId) +
    '/databases/' + encodeURIComponent(databaseId) + '/documents:batchGet';
  async function batchGet(documents, stage) {
    return monthlyFirestorePost(endpoint, accessToken, {documents}, stage, fetcher);
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const [firstRow] = await batchGet([headName], "Firestore 工作區 head");
    const first = parseTutorFlowHead(firstRow, headName);
    const names = Array.from({length: first.chunkCount}, (_, index) => headName + '/chunks/' + index);
    const rows = await batchGet(names, "Firestore 工作區 chunks");
    const [latestRow] = await batchGet([headName], "Firestore 工作區版本核對");
    const latest = parseTutorFlowHead(latestRow, headName);
    if (first.revision !== latest.revision || first.chunkCount !== latest.chunkCount ||
        first.mutationId !== latest.mutationId || first.updateTime !== latest.updateTime) {
      continue;
    }
    return {
      revision: first.revision,
      chunkCount: first.chunkCount,
      workspace: decodeTutorFlowChunks(rows, names)
    };
  }
  throw tutorFlowError('workspace-conflict', '工作區正在更新，請重新載入月結預覽。');
}
function tutorFlowCourseHours(course) {
  // Both ends are on the same local teaching date in Taiwan.
  const start = Date.parse(course.date + 'T' + course.start + ':00+08:00');
  const end = Date.parse(course.date + 'T' + course.end + ':00+08:00');
  return Math.max(0, (end - start) / 3600000);
}
function tutorFlowCourseAmount(course) {
  return tutorFlowCourseHours(course) * (Number(course.rateSnapshot) || 0);
}
function studentSettlementTiming(student) {
  if (student?.settlementTiming === "monthEnd") return "monthEnd";
  if (student?.settlementTiming === "perLesson") return "perLesson";
  return "monthStart";
}
function monthlyDueDateLabel(month) {
  const [year, m] = month.split("-").map(Number);
  const due = new Date(Date.UTC(year, m, 5));
  return due.getUTCFullYear() + " 年 " + (due.getUTCMonth() + 1) + " 月 5 日";
}
function tutorFlowStudentMonth(workspace, studentId, month, {forSchedule = false} = {}) {
  if (typeof studentId !== 'string' || !/^[\w.-]{1,160}$/.test(studentId) ||
      typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    throw tutorFlowError('invalid-argument', '請使用有效的 studentId 和 YYYY-MM。');
  }
  const student = workspace.students.find(item => item.id === studentId);
  const studentCourses = workspace.courses.filter(course => course.studentId === studentId);
  if (!student && !studentCourses.length) {
    throw tutorFlowError('student-not-found', '工作區沒有此學生或其歷史課程。');
  }
  const settlementTiming = studentSettlementTiming(student);
  const allowedStatuses = !forSchedule && settlementTiming === 'monthEnd' ? ['completed'] : ['scheduled', 'completed'];
  const historicalName = studentCourses.find(course => course.studentNameSnapshot)?.studentNameSnapshot;
  const rows = [];
  const seen = new Set();
  const totals = {hours: 0, amount: 0};
  for (const course of studentCourses) {
    if (!course.date.startsWith(month + '-') || !allowedStatuses.includes(course.status) ||
        seen.has(course.id)) continue;
    seen.add(course.id);
    const hours = tutorFlowCourseHours(course);
    const amount = tutorFlowCourseAmount(course);
    if (!Number.isFinite(hours) || !Number.isFinite(amount)) {
      throw tutorFlowError('invalid-course', '指定學生與月份有無法計算的課程資料。');
    }
    rows.push({
      id: course.id, date: course.date, start: course.start, end: course.end,
      status: course.status, hours, amount
    });
    totals.hours += hours;
    totals.amount += amount;
  }
  rows.sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start) || a.id.localeCompare(b.id));
  return {studentId, studentName: student?.name ?? historicalName ?? '未指定學生', settlementTiming, month, rows, totals};
}
const defaultProject = PROJECT_ID;
export async function handleStudentLookup(request, env, fetcher = fetch) {
  const origin = request.headers.get("Origin");
  const allowedOrigin = env.TUTORFLOW_ADMIN_ORIGIN || "https://naco727.github.io";
  const headers = {"Cache-Control": "no-store", "Vary": "Origin"};
  const reply = (body, status = 200) => Response.json(body, {status, headers});
  if (origin) {
    if (origin !== allowedOrigin && origin !== new URL(request.url).origin) {
      return reply({code: "forbidden"}, 403);
    }
    headers["Access-Control-Allow-Origin"] = origin;
  }
  if (request.method === "OPTIONS") {
    return new Response(null, {status: 204, headers: {
      ...headers,
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type"
    }});
  }
  if (request.method !== "POST") return reply({code: "method-not-allowed"}, 405);
  const idToken = request.headers.get("Authorization")?.match(/^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i)?.[1];
  if (!idToken || idToken.length > 8192) return reply({code: "unauthenticated"}, 401);
  const teacherUid = env.TUTORFLOW_TEACHER_UID || env.TEACHER_UID;
  const apiKey = env.FIREBASE_WEB_API_KEY;
  if (!apiKey || typeof teacherUid !== "string" || !/^[^/\s]{1,128}$/.test(teacherUid) ||
      /^(__.*__|\.{1,2})$/.test(teacherUid)) return reply({code: "not-configured"}, 503);
  try {
    const post = (url, body, authorization = {}) => fetcher(url, {
      method: "POST",
      headers: {"Content-Type": "application/json", ...authorization},
      body: JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(10000)
    });
    const authUrl = new URL("https://identitytoolkit.googleapis.com/v1/accounts:lookup");
    authUrl.searchParams.set("key", apiKey);
    const auth = await post(authUrl.href, {idToken});
    if (!auth.ok) return auth.status === 400 || auth.status === 401
      ? reply({code: "unauthenticated"}, 401) : reply({code: "lookup-unavailable"}, 503);
    const {users} = await auth.json();
    const teacher = users?.[0];
    if (users?.length !== 1 || teacher?.localId !== teacherUid || teacher.emailVerified !== true || teacher.disabled) {
      return reply({code: "forbidden"}, 403);
    }
    const body = await request.json().catch(() => null);
    const name = body?.name;
    if (typeof name !== "string" || !name.trim() || new TextEncoder().encode(name).length > 1500) {
      return reply({code: "invalid-name"}, 400);
    }
    const project = env.FIREBASE_PROJECT_ID || defaultProject;
    const database = env.FIRESTORE_DATABASE_ID || "(default)";
    const parent = "projects/" + encodeURIComponent(project) + "/databases/" + encodeURIComponent(database) +
      "/documents/teachers/" + encodeURIComponent(teacherUid);
    const response = await post("https://firestore.googleapis.com/v1/" + parent + ":runQuery", {
      structuredQuery: {
        from: [{collectionId: "studentBindingIndex"}],
        select: {fields: [{fieldPath: "name"}]},
        where: {compositeFilter: {op: "AND", filters: [
          {fieldFilter: {field: {fieldPath: "name"}, op: "EQUAL", value: {stringValue: name}}},
          {fieldFilter: {field: {fieldPath: "active"}, op: "EQUAL", value: {booleanValue: true}}}
        ]}},
        limit: 2
      }
    }, {Authorization: "Bearer " + idToken});
    if (response.status === 401) return reply({code: "unauthenticated"}, 401);
    if (response.status === 403) return reply({code: "forbidden"}, 403);
    if (!response.ok) return reply({code: "lookup-unavailable"}, 503);
    const rows = (await response.json()).flatMap(row => row.document ? [row.document] : []);
    if (rows.length !== 1) return reply({status: rows.length ? "ambiguous" : "not-found"});
    const document = rows[0];
    const studentId = document.name?.split("/").at(-1);
    if (!studentId || document.fields?.name?.stringValue !== name) return reply({code: "lookup-unavailable"}, 503);
    return reply({status: "matched", student: {id: studentId, name}});
  } catch {
    return reply({code: "lookup-unavailable"}, 503);
  }
}
// Teacher mode: single owner, separate from parent bindings.
const teacherKey = env => 'teacher:owner:' + teacherUid(env);
const teacherCodeKey = env => teacherKey(env) + ':code';
const teacherStateKey = (env,id) => teacherKey(env) + ':state:' + id;
function teacherPage(request) {
  if(request.method !== 'GET') return new Response('Method Not Allowed',{status:405});
  const nonce=crypto.randomUUID();
  return new Response(`<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>教師 LINE 綁定</title><style nonce="${nonce}">*{box-sizing:border-box}body{font:15px/1.65 system-ui,-apple-system,"Noto Sans TC",sans-serif;background:#F5F8F5;color:#253E33;max-width:560px;margin:40px auto;padding:28px;border:1px solid #E5ECE7;border-radius:20px;box-shadow:0 10px 30px #24443210}h1{font-size:25px;letter-spacing:-.03em;margin:0 0 22px}label{font-size:13px;color:#667A6D;font-weight:650}input,button{font:inherit;padding:12px;margin:8px 0;box-sizing:border-box;width:100%;border-radius:10px;min-height:46px}input{border:1px solid #CFDDD2}button{background:#39715D;color:white;border:0;font-weight:650;cursor:pointer}button:nth-of-type(2){background:#EAF2EC;color:#39715D}button:nth-of-type(3){background:#FFF2EE;color:#A34F43}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#F2F7F3;border-radius:12px;padding:15px;min-height:45px}a{color:#39715D}@media(max-width:600px){body{margin:12px;padding:20px}}</style><h1>教師 LINE 綁定</h1><label>月結管理密鑰<input id="key" type="password" autocomplete="off"></label><button id="create">產生綁定碼</button><button id="check">查看綁定狀態</button><button id="remove">解除教師綁定</button><pre id="out"></pre><a href="/admin/monthly">返回月結管理</a><script nonce="${nonce}">const el=id=>document.getElementById(id);async function run(action){try{const r=await fetch('/admin/teacher-link',{method:'POST',headers:{Authorization:'Bearer '+el('key').value,'Content-Type':'application/json'},body:JSON.stringify({action})});const d=await r.json();el('out').textContent=d.message||d.error;}catch{el('out').textContent='操作失敗，請稍後再試。';}}el('create').onclick=()=>run('create');el('check').onclick=()=>run('check');el('remove').onclick=()=>{if(confirm('確定解除教師 LINE 綁定？'))run('remove');};</script></html>`,{headers:{'Content-Type':'text/html;charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'none'; script-src 'nonce-"+nonce+"'; style-src 'nonce-"+nonce+"'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'"}});
}
async function teacherLinkAdmin(request,env){
  if(request.method!=='POST')return jsonReply({error:'Method Not Allowed'},405);
  if(!env.MONTHLY_BINDINGS || !env.MONTHLY_ADMIN_KEY || env.MONTHLY_ADMIN_KEY.length<32 || !await verifyAdmin(request,env.MONTHLY_ADMIN_KEY))return jsonReply({error:'密鑰錯誤或尚未設定'},403);
  const origin=request.headers.get('Origin');if(origin&&origin!==new URL(request.url).origin)return jsonReply({error:'來源不符'},403);
  const action=(await request.json().catch(()=>null))?.action, kv=env.MONTHLY_BINDINGS;
  const key=teacherKey(env), existing=await kv.get(key,'json');
  if(action==='check')return jsonReply({message:existing?'已綁定：'+existing.boundAt:'尚未綁定'});
  if(action==='remove'){await kv.delete(teacherCodeKey(env));await kv.delete(key);return jsonReply({message:'已解除教師綁定。KV 同步可能需要時間。'});}
  if(action!=='create')return jsonReply({error:'未知操作'},400);
  if(existing)return jsonReply({error:'已有教師綁定，請先解除。'},409);
  const code=monthlyHex(crypto.getRandomValues(new Uint8Array(16)));
  await kv.put(teacherCodeKey(env),JSON.stringify({digest:monthlyHex(await monthlyDigest(code)),expires:Date.now()+300000}),{expirationTtl:300});
  return jsonReply({message:'請用私人 LINE 傳送以下完整指令（5 分鐘內有效）：\n教師綁定 '+code});
}
// Nami家教教師端統一設計：純白、細線分組、資訊卡與底部操作列。
function teacherButton(label,data){return {type:'button',height:'sm',style:'secondary',action:{type:'postback',label,data}};}
const TEACHER_UI={ink:'#253E33',green:'#39715D',muted:'#79887E',line:'#E8EEEA',pale:'#F4F7F4'};
function teacherFrame(title,subtitle,contents,actions=[],eyebrow='NAMI 家教  /  TEACHER'){
  const U=TEACHER_UI;
  const main=[
    t(eyebrow,{size:'xxs',weight:'bold',color:U.green}),
    t(title,{size:'xl',weight:'bold',color:U.ink,margin:'sm',wrap:true}),
    ...(subtitle?[t(subtitle,{size:'sm',color:U.muted,margin:'sm',wrap:true})]:[]),
    {type:'separator',color:U.line,margin:'lg'},
    ...contents
  ];
  const bubble={type:'bubble',size:'mega',body:b(main,{backgroundColor:'#FFFFFF',paddingAll:'20px',spacing:'xs'})};
  if(actions.length) bubble.footer=b(actions.map((x,i)=>({
    ...x,
    style:x.action?.data?.includes(':unbind:')?'primary':(i===0&&!x.action?.data?.includes(':menu')?'primary':'secondary'),
    ...(x.action?.data?.includes(':unbind:')?{color:'#A84842'}:(i===0&&!x.action?.data?.includes(':menu')?{color:U.green}:{})),
    margin:i?'sm':'none'
  })),{paddingAll:'16px',spacing:'sm',backgroundColor:'#FFFFFF'});
  return {type:'flex',altText:'Nami家教｜'+title,contents:bubble};
}
function teacherCard(title,lines,buttons=[]){
  const U=TEACHER_UI;
  const content=lines.map((line,i)=>b([
    t(String(line),{size:'sm',color:U.ink,wrap:true})
  ],{paddingTop:i?'8px':'2px',paddingBottom:'8px',spacing:'xs'}));
  return teacherFrame(title,'',content,buttons);
}
function teacherSelectCard(title,subtitle,entries,back,footnote=''){
  const U=TEACHER_UI;
  const content=entries.length?entries.flatMap((entry,i)=>{
    const item=b([
      r([
        b([
          t(entry.title,{size:'md',weight:'bold',color:U.ink,wrap:true}),
          ...(entry.detail?[t(entry.detail,{size:'xs',color:U.muted,margin:'sm',wrap:true})]:[])
        ],{flex:1,spacing:'xs'}),
        t('›',{size:'xl',color:U.green,align:'end',flex:0})
      ],{spacing:'md'})
    ],{paddingTop:'13px',paddingBottom:'13px',action:{type:'postback',label:entry.label||'查看',data:entry.data}});
    return i?[{type:'separator',color:U.line},item]:[item];
  }):[t('目前沒有可操作的資料',{size:'sm',color:U.muted,margin:'lg'})];
  if(footnote)content.push(b([t(footnote,{size:'xs',color:U.muted,wrap:true})],{margin:'lg',paddingAll:'10px',backgroundColor:U.pale,cornerRadius:'8px'}));
  return teacherFrame(title,subtitle,content,[back]);
}
// 教師綁定管理分頁：只顯示當頁六筆，切換頁面不必重新載入 Firestore。
const TEACHER_BINDINGS_PER_PAGE=4;
// Read only the current page from the lightweight Firestore index. An extra row
// tells the UI whether a next page exists, without counting all students.
async function teacherBindingIndexPage(env,accessToken,page){
  if(!Number.isSafeInteger(page)||page<0||page>500)return {entries:[],hasNext:false};
  const query={structuredQuery:{
    from:[{collectionId:'studentBindingIndex'}],
    select:{fields:[{fieldPath:'name'},{fieldPath:'active'}]},
    where:{fieldFilter:{field:{fieldPath:'active'},op:'EQUAL',value:{booleanValue:true}}},
    orderBy:[{field:{fieldPath:'__name__'},direction:'ASCENDING'}],
    offset:page*TEACHER_BINDINGS_PER_PAGE,
    limit:TEACHER_BINDINGS_PER_PAGE+1
  }};
  const endpoint=firestoreBase(env)+'/teachers/'+encodeURIComponent(teacherUid(env))+':runQuery';
  const rows=await monthlyFirestorePost(endpoint,accessToken,query,'Firestore 教師綁定分頁');
  const all=rows.flatMap(row=>{
    const doc=row?.document;
    if(!doc||doc.fields?.active?.booleanValue!==true)return [];
    const id=doc.name?.split('/').at(-1),name=doc.fields?.name?.stringValue;
    return id&&typeof name==='string'?[{id,name}]:[];
  });
  return {entries:all.slice(0,TEACHER_BINDINGS_PER_PAGE),hasNext:all.length>TEACHER_BINDINGS_PER_PAGE};
}
// Read just the four visible KV binding pointers in parallel. This is a
// display hint; full active-status validation runs again on the detail screen.
async function teacherVisibleBindingStatuses(env,entries){
  return teacherMapLimited(entries,4,async entry=>{
    try{
      const direct=await env.MONTHLY_BINDINGS.get(studentKey(env,entry.id),'json');
      if(!validMonthlyBinding(direct,teacherUid(env))||direct.studentId!==entry.id)return {...entry,bound:false};
      const identity=JSON.stringify([direct.teacherUid,direct.studentId,direct.lineUserId,direct.bindingId??direct.boundAt]);
      const [reverse,inactive]=await Promise.all([
        env.MONTHLY_BINDINGS.get(parentKey(env,direct.lineUserId),'json'),
        env.MONTHLY_BINDINGS.get('monthly:binding-inactive:'+monthlyHex(await monthlyDigest(identity)))
      ]);
      return {...entry,bound:!inactive&&parentBindingEntries(reverse).some(item=>sameMonthlyBinding(direct,item))};
    }catch(error){
      console.error('Teacher binding status lookup failed',error?.name||'Error');
      return {...entry,bound:null};
    }
  });
}
function teacherBindingsPageCard(state){
  const entries=Array.isArray(state?.entries)?state.entries:[];
  const page=state?.page||0;
  const U=TEACHER_UI;
  const content=entries.length?entries.flatMap((entry,i)=>{
    const item=b([r([
      b([t(entry.name||'未命名學生',{size:'md',weight:'bold',color:U.ink,wrap:true}),t(entry.bound===null?'狀態暫時無法查詢':entry.bound?'已綁定家長':'尚未綁定',{size:'xs',color:U.muted,margin:'sm'})],{flex:1,spacing:'xs'}),
      t('›',{size:'xl',color:U.green,flex:0})
    ],{spacing:'md'})],{paddingTop:'12px',paddingBottom:'12px',action:{type:'postback',label:'查看學生綁定',data:'tf-teacher:pick:'+state.nonce+':'+i}});
    return i?[{type:'separator',color:U.line},item]:[item];
  }):[t('目前尚無學生資料',{size:'sm',color:U.muted,margin:'lg'})];
  content.push({type:'separator',color:U.line,margin:'lg'});
  content.push(r([
    t('每頁最多 4 位',{size:'xs',color:U.muted,flex:1}),
    t('第 '+(page+1)+' 頁',{size:'xs',weight:'bold',color:U.green,align:'end',flex:1})
  ],{margin:'md'}));
  const controls=[];
  if(page>0)controls.push(teacherButton('上一頁','tf-teacher:binding-page:'+state.nonce+':'+(page-1)));
  if(state.hasNext)controls.push(teacherButton('下一頁','tf-teacher:binding-page:'+state.nonce+':'+(page+1)));
  const card=teacherFrame('家長綁定管理','選擇要查看的學生',content,[teacherBack()]);
  if(controls.length)card.contents.body.contents.push(r(controls,{spacing:'sm',margin:'lg'}));
  return card;
}
function teacherHistoryCard(records,hasOld,back){
  const U=TEACHER_UI;
  const content=[];
  if(!records.length)content.push(t('尚無通知紀錄',{color:U.muted,margin:'lg'}));
  for(let i=0;i<records.length;i++){
    const x=records[i];
    if(i)content.push({type:'separator',color:U.line,margin:'md'});
    content.push(r([
      b([t(String(x.studentName||'學生'),{size:'md',weight:'bold',color:U.ink}),t(String(x.month||''),{size:'xs',color:U.muted,margin:'sm'})],{flex:1}),
      t(String(x.status||'—'),{size:'xs',weight:'bold',color:U.green,flex:0})
    ],{margin:'lg'}));
  }
  if(hasOld)content.push(t('較早的月結紀錄可於網頁版查看。',{size:'xs',color:U.muted,margin:'lg'}));
  return teacherFrame('通知紀錄','近期 LINE 通知狀態',content,[back]);
}
function teacherBindingCard(student,name,date,confirm,back){
  const U=TEACHER_UI;
  const rows=[['學生',student],['LINE 家長',name],['綁定日期',date||'未提供']];
  const contents=rows.flatMap(([label,value],i)=>[
    ...(i?[{type:'separator',color:U.line,margin:'md'}]:[]),
    r([t(label,{size:'xs',color:U.muted,flex:0}),t(String(value),{size:'sm',weight:'bold',color:U.ink,align:'end',flex:1,wrap:true})],{margin:'md'})
  ]);
  contents.push(t('解除後家長需重新完成綁定。',{size:'xs',color:'#A15B49',margin:'lg'}));
  return teacherFrame('綁定資料','請核對家長身分後再操作',contents,[confirm,back]);
}
function teacherMonthlyPreviewCard(student,month,recipient,statement,send,back){
  const U=TEACHER_UI;
  const isMonthEnd=statement.settlementTiming==='monthEnd';
  const data=[['課程堂數',String(statement.rows.length)+' 堂'],['總時數',String(statement.totals.hours)+' 小時'],['總費用',money(statement.totals.amount)]];
  const content=[
    t('收件家長：'+recipient,{size:'sm',color:U.muted,margin:'lg',wrap:true}),
    r(data.map(([label,value])=>b([
      t(label,{size:'xxs',color:U.muted}),
      t(value,{size:'md',weight:'bold',color:U.green,margin:'sm',wrap:true})
    ],{flex:1,spacing:'xs'})),{paddingAll:'12px',backgroundColor:U.pale,cornerRadius:'10px',margin:'lg',spacing:'sm'}),
    t(isMonthEnd?'本月已完成課程':'本月課程',{size:'sm',weight:'bold',color:U.ink,margin:'lg'}),
    ...statement.rows.map((row)=>r([
      t(String(row.date),{size:'sm',color:U.ink,flex:1}),
      t(String(row.start)+'–'+String(row.end),{size:'sm',color:U.muted,align:'end',flex:1})
    ],{margin:'md'})),
    t(isMonthEnd?'將直接送出時間與費用確認卡（次月 5 日前繳費）。':'確認學生、家長與時數後再發送。',{size:'xs',color:U.muted,margin:'lg'})
  ];
  return teacherFrame(student+'｜月結預覽',isMonthEnd?month+' · 月末月結（僅已完成）':month,content,[send,back]);
}
// TutorFlow 教學紀錄存在 chunks 還原後的 workspace.notes，並非 courses[]。
// 與 TutorFlow noteForCourse() 相容：優先 courseId，舊資料再依學生+日期比對。
// 為避免錯誤寄送，遇到不同學生、重複關聯或日期備援歧義時不自動挑選紀錄。
function tutorFlowLessonReport(workspace,courseId){
  const course=workspace.courses?.find(c=>c?.id===courseId);
  if(!course || !Array.isArray(workspace.notes))return null;

  const linked=workspace.notes.filter(n=>n&&n.courseId===course.id);
  // courseId 已明確指向某堂課，但學生不符時絕不改用模糊日期備援。
  if(linked.some(n=>n.studentId!==course.studentId))return null;
  if(linked.length>1)return null;
  let note=linked[0]||null;

  if(!note){
    // 舊資料沒有 courseId；同天同學生可能有多堂課或多份紀錄。
    // 兩邊都唯一時才允許用日期回退配對。
    const candidates=workspace.notes.filter(n=>n&&(!n.courseId)&&n.studentId===course.studentId&&n.date===course.date);
    const sameDayCourses=workspace.courses.filter(c=>c&&c.studentId===course.studentId&&c.date===course.date);
    if(candidates.length!==1 || sameDayCourses.length!==1)return null;
    note=candidates[0];
  }
  if(note.studentId!==course.studentId)return null;

  const sections=[
    ['本堂內容',note.content],
    ['學生表現',note.performance],
    ['待加強',note.weakness],
    ['回家作業',note.homework],
    ['下次教學計畫',note.nextPlan]
  ].filter(([,value])=>typeof value==='string' && value.trim());
  // 沒有必填的本堂內容，不能發送空紀錄或只有私人空欄位的卡片。
  if(typeof note.content!=='string'||!note.content.trim())return null;
  return sections.map(([label,value])=>label+'：'+value.trim()).join('\n\n');
}
function tutorFlowLessonMessage(studentName,course,report){
  return '【TutorFlow 課程紀錄】\n學生：'+studentName+'\n日期：'+course.date+'\n時間：'+(course.start||'')+'–'+(course.end||'')+'\n\n'+report;
}
// 給家長的課程紀錄：真正的 LINE Flex Message，而不是純文字。
// 將同一張卡片用於教師預覽與實際推送，避免預覽和實際發送內容不一致。
function tutorFlowLessonFlex(studentName,course,report,base,preview=false,nonce=''){
  // Nami家教：家長課後紀錄 Flex；純白全寬內容，僅在有填寫時顯示區塊。
  // 保留 TutorFlow notes 中的換行、編號，避免把多行作業擠成同一行。
  const sections=String(report).split(/\n\s*\n/).map(v=>v.trim()).filter(Boolean);
  const records=[];
  for(const section of sections){
    const match=section.match(/^([^：\n]{2,12})：([\s\S]+)$/);
    const label=match?match[1].trim():'教學內容';
    const value=(match?match[2]:section).trim();
    if(!value)continue;
    if(records.length)records.push({type:'separator',color:'#E5EBE6',margin:'lg'});
    records.push(b([
      t(label,{size:'sm',weight:'bold',color:'#39715D',wrap:true}),
      t(value,{size:'md',color:'#263B30',wrap:true,margin:'sm'})
    ],{spacing:'xs',margin:'md'}));
  }
  const minuteOfDay=value=>{
    const m=/^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(value||'').trim());
    return m?Number(m[1])*60+Number(m[2]):null;
  };
  const start=minuteOfDay(course.start),end=minuteOfDay(course.end);
  const hours=start!==null&&end!==null&&end>start
    ?String(Number(((end-start)/60).toFixed(2)))+' 小時':null;
  const date=String(course.date||'').replace(/-/g,'/');
  const period=(course.start||'')+'–'+(course.end||'');
  const infoLine=date+'  '+period;
  const headerRow=[
    b([
      t('Nami家教',{size:'xs',weight:'bold',color:'#39715D'}),
      t(studentName+'｜課後紀錄',{size:'lg',weight:'bold',color:'#233D32',margin:'sm',wrap:true})
    ],{flex:1,spacing:'xs'}),
    icon(base,'book','28px')
  ];
  const bodyContents=[
    r(headerRow,{alignItems:'center'}),
    b([
      t(infoLine,{size:'sm',color:'#273D32',wrap:true}),
      ...(hours?[t(hours,{size:'md',weight:'bold',color:'#39715D',margin:'sm'})]:[])
    ],{backgroundColor:'#F4F7F4',cornerRadius:'8px',paddingAll:'12px',margin:'lg',spacing:'xs'}),
    {type:'separator',color:'#E5EBE6',margin:'lg'},
    ...records,
    {type:'separator',color:'#E5EBE6',margin:'xl'},
    t('Nami家教 · 課後學習回饋',{size:'xs',color:'#849087',align:'center',margin:'md'})
  ];
  const contents={
    type:'bubble',size:'mega',
    body:b(bodyContents,{backgroundColor:'#FFFFFF',paddingAll:'16px',spacing:'xs'})
  };
  if(preview){
    contents.footer=b([
      t('請確認學生及內容後再發送',{size:'sm',color:C.muted}),
      teacherButton('確認發送給家長','tf-teacher:lesson-send:'+nonce),
      teacherBack()
    ],{spacing:'sm',paddingAll:'16px',backgroundColor:'#FFFFFF'});
  }
  return {type:'flex',altText:'Nami家教 課後學習紀錄｜'+studentName,contents};
}
function teacherLessonLogKey(env,courseId,digest){
  // Hash courseId to avoid unsafe KV key size/format from external workspace data.
  return 'teacher:lesson-sent:'+teacherUid(env)+':'+encodeURIComponent(courseId).slice(0,160)+':'+digest;
}
async function teacherLessonRetryKey(env,courseId,digest){
  const bytes=(await monthlyDigest('lesson-notification:'+teacherUid(env)+':'+courseId+':'+digest)).slice(0,16);
  bytes[6]=(bytes[6]&0x0f)|0x40;
  bytes[8]=(bytes[8]&0x3f)|0x80;
  const hex=monthlyHex(bytes);
  return hex.slice(0,8)+'-'+hex.slice(8,12)+'-'+hex.slice(12,16)+'-'+hex.slice(16,20)+'-'+hex.slice(20,32);
}
function teacherMenu(){
  const links=[
    ['月結管理','預覽課表與發送月結','tf-teacher:monthly'],
    ['綁定管理','查看家長與解除綁定','tf-teacher:bindings'],
    ['通知紀錄','確認近期發送狀態','tf-teacher:history'],
    ['課後紀錄','選擇當日課程並手動發送','tf-teacher:lesson'],
    ['家長選單','檢查家長查看的選單','tf-teacher:parent']
  ];
  const contents=[
    t('NAMI家教  /  TEACHER',{size:'xs',color:'#688B7B',weight:'bold'}),
    t('教師管理中心',{size:'xl',color:'#233D32',weight:'bold',margin:'sm'}),
    t('課務與通知由你確認後送出',{size:'sm',color:'#6A7970',margin:'xs'}),
    {type:'separator',color:'#E5EBE6',margin:'lg'}
  ];
  for(const [title,description,data] of links){
    contents.push(r([
      b([
        t(title,{size:'md',color:'#233D32',weight:'bold'}),
        t(description,{size:'xs',color:'#7C8980',margin:'xs'})
      ],{flex:1,spacing:'xs'}),
      {type:'button',height:'sm',style:'secondary',flex:0,action:{type:'postback',label:'開啟',data}}
    ],{spacing:'md',paddingAll:'11px',backgroundColor:'#F6F8F6',cornerRadius:'10px',margin:'md'}));
  }
  return {type:'flex',altText:'Nami家教｜教師管理中心',contents:{type:'bubble',size:'mega',body:b(contents,{backgroundColor:'#FFFFFF',paddingAll:'18px',spacing:'xs'})}};
}
function nextTeacherMonth(){const d=new Date(taipeiToday()+'T00:00:00Z');d.setUTCDate(1);d.setUTCMonth(d.getUTCMonth()+1);return d.toISOString().slice(0,7);}
function teacherBack(){return teacherButton('返回教師選單','tf-teacher:menu');}
function teacherLogKey(env,flow){return 'teacher:notice:'+teacherUid(env)+':'+String(9999999999999-(flow.expiresAt-MONTHLY_CONFIRM_TTL*1000)).padStart(13,'0')+':'+flow.id;}
async function teacherLog(env,flow,statement,status){try{const k=teacherLogKey(env,flow);if(!await env.MONTHLY_BINDINGS.get(k))await env.MONTHLY_BINDINGS.put(k,JSON.stringify({id:flow.id,studentName:statement.studentName,month:flow.month,status,sentAt:new Date().toISOString()}));}catch(e){console.error('Teacher log failed');}}
async function teacherLogStatus(env,flow,status){try{const k=teacherLogKey(env,flow),old=await env.MONTHLY_BINDINGS.get(k,'json');if(old)await env.MONTHLY_BINDINGS.put(k,JSON.stringify({...old,status}));}catch(e){console.error('Teacher log update failed');}}
// Teacher read-only list lookups: bounded concurrency keeps latency low without flooding KV / Firestore.
async function teacherMapLimited(items, limit, mapper) {
  const result = new Array(items.length);
  let next = 0;
  const count = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({length: count}, async () => {
    while (next < items.length) {
      const index = next++;
      result[index] = await mapper(items[index], index);
    }
  }));
  return result;
}
async function handleTeacher(event,env,base){
  const id=getUserId(event), kv=env.MONTHLY_BINDINGS;
  let data=event.type==='postback'?event.postback?.data||'':'';
  const text=event.type==='message'&&event.message?.type==='text'?event.message.text.trim():'';
  const cmd=data.startsWith('tf-teacher:');
  const linking=text.startsWith('教師綁定 ');
  const opening=data==='menu_open'||['選單','查看選單','老師選單'].includes(text);
  if(!cmd&&!linking&&!opening&&!/^月結 \d{4}-\d{2}$/.test(text))return false;
  if(!id||!kv||!env.MONTHLY_ADMIN_KEY){return cmd||linking;}
  let teacherSession=null;
  const sessionKey='teacher:session:'+teacherUid(env)+':'+id;
  const say=async message=>{
    const outgoing=typeof message==='string'?{type:'text',text:message}:message;
    // One card = one session. Every NEW teacher card invalidates every prior card,
    // even if opened from the same teacher menu (monthly, bindings, history, etc).
    if(outgoing?.type==='flex'){
      const actions=[];
      const collect=node=>{
        if(!node||typeof node!=='object')return;
        if(node.action?.type==='postback'&&typeof node.action.data==='string'&&node.action.data.startsWith('tf-teacher:'))actions.push(node.action);
        if(Array.isArray(node)){for(const child of node)collect(child);}
        else for(const value of Object.values(node))if(value&&typeof value==='object')collect(value);
      };
      collect(outgoing.contents);
      if(actions.length){
        teacherSession=crypto.randomUUID();
        // Write before replying: buttons are valid only when latest token matches.
        await kv.put(sessionKey,teacherSession,{expirationTtl:86400});
        for(const action of actions){
          // Never append twice to a reused Flex object.
          action.data=action.data.replace(/:s:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/,'')+':s:'+teacherSession;
        }
      }
    }
    return reply(env,event.replyToken,outgoing);
  };
  const key=teacherKey(env);
  const teacherStartedAt=Date.now();
  try{
    let owner=await kv.get(key,'json');
    if(linking){
      const code=text.slice("教師綁定 ".length).trim();const pending=await kv.get(teacherCodeKey(env),'json');
      if(owner||!pending||pending.expires<=Date.now()||! /^[0-9a-f]{32}$/.test(code)||pending.digest!==monthlyHex(await monthlyDigest(code))){await say('綁定碼無效或已過期。');return true;}
      await kv.delete(teacherCodeKey(env));
      await kv.put(key,JSON.stringify({lineUserId:id,teacherUid:teacherUid(env),boundAt:new Date().toISOString()}));
      await say('教師帳號已綁定。請重新點擊查看選單。');return true;
    }
    if(owner?.lineUserId!==id||owner.teacherUid!==teacherUid(env))return cmd||text==='老師選單';
    // A new menu invalidates all buttons on older teacher cards.
    if(opening){
      await kv.delete(teacherStateKey(env,id));
      await say(teacherMenu());return true;
    }
    if(cmd){
      const match=data.match(/^(tf-teacher:.*):s:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/);
      if(!match)return true; // Old cards predate the version tag; silently ignore.
      const latest=await kv.get(sessionKey);
      if(!latest||latest!==match[2])return true;
      // Consume this card's token immediately, including for actions answered in text.
      // A new teacher card will issue a fresh token via say().
      await kv.delete(sessionKey);
      data=match[1];
      teacherSession=match[2];
    }
    if(data==='tf-teacher:menu'){
      await kv.delete(teacherStateKey(env,id));
      await say(teacherMenu());return true;
    }
    if(data==='tf-teacher:parent'){await say(menuMessage(base));return true;}
    // Text commands also need a current session for the resulting buttons.
    if(/^月結 \d{4}-\d{2}$/.test(text)){
      await kv.delete(teacherStateKey(env,id));
    }
    const action=data.slice('tf-teacher:'.length);
    const nonce=crypto.randomUUID();
    const stateKey=teacherStateKey(env,id);
    const state=await kv.get(stateKey,'json');
    // 手動發送當日已完成的 TutorFlow 課程紀錄；不會定時或自動發送。
    if(action==='lesson'){
      const token=await firebaseAccessToken(env),{workspace,revision}=await loadMonthlyWorkspace(env,token);
      const today=taipeiToday();
      const completed=workspace.courses.filter(c=>c && c.date===today && c.status==='completed' && typeof c.id==='string' && typeof c.studentId==='string');
      const courses=completed.slice(0,10).map(c=>({id:c.id,studentId:c.studentId,date:c.date,start:c.start,end:c.end}));
      const lessonState={mode:'lesson-list',courses,nonce,day:today};
      await kv.put(stateKey,JSON.stringify(lessonState),{expirationTtl:600});
      const studentNames=new Map(workspace.students.map(st=>[st.id,st.name||'未命名學生']));
      const entries=courses.map((c,i)=>{
        const studentName=studentNames.get(c.studentId)||'未命名學生';
        const hasReport=!!tutorFlowLessonReport(workspace,c.id);
        const label=Array.from(studentName+' '+(c.start||'')+(hasReport?'':' · 無紀錄')).slice(0,20).join('');
        return {title:studentName,detail:(c.start||'')+'–'+(c.end||'')+(hasReport?' · 可預覽':' · 尚無教學紀錄'),label,data:'tf-teacher:lesson-pick:'+nonce+':'+i};
      });
      await say(teacherSelectCard('今日課後紀錄',today+' · 選擇已完成課程',entries,teacherBack(),completed.length>10?'僅顯示前 10 堂，其他課程請至 TutorFlow 查看。':'課後紀錄只會在老師確認後發送。'));return true;
    }
    if(action.startsWith('lesson-pick:') && state?.mode==='lesson-list'){
      const p=action.split(':');
      const index=Number(p[2]);
      const chosen=(p[1]===state.nonce && Number.isInteger(index))?state.courses?.[index]:null;
      if(!chosen){await say('操作已過期，請重新開啟今日課程紀錄。');return true;}
      const token=await firebaseAccessToken(env),{workspace}=await loadMonthlyWorkspace(env,token);
      const course=workspace.courses.find(c=>c.id===chosen.id&&c.studentId===chosen.studentId&&c.date===state.day&&c.status==='completed');
      if(!course){await say('課程狀態已改變，請重新開啟今日課程紀錄。');return true;}
      const report=tutorFlowLessonReport(workspace,course.id);
      if(!report){await say('找不到這堂課的可傳送教學紀錄。請確認 TutorFlow 已同步、學生一致，且同日未關聯紀錄沒有歧義。');return true;}
      const binding=await getBoundParent(env,course.studentId,token,workspace);
      if(!binding){await say('這位學生目前沒有有效家長綁定，無法發送。');return true;}
      const student=workspace.students.find(st=>st.id===course.studentId);
      const message=tutorFlowLessonMessage(student?.name||'學生',course,report);
      if(message.length>2000){await say('這份課程紀錄太長，為了避免預覽不完整，請先在 TutorFlow 精簡至約 2,000 字內再傳送。');return true;}
      const digest=monthlyHex(await monthlyDigest(JSON.stringify([course.id,course.studentId,course.date,report,message])));
      const logKey=teacherLessonLogKey(env,course.id,digest);
      const prior=await kv.get(logKey,'json');
      if(prior?.status==='sent'){await say('這個版本的課程紀錄已發送過，請勿重複發送。');return true;}
      const requestId=crypto.randomUUID();
      await kv.put(stateKey,JSON.stringify({mode:'lesson-preview',nonce,courseId:course.id,studentId:course.studentId,day:state.day,reportDigest:digest,recipient:binding.lineUserId,requestId}),{expirationTtl:600});
      await say(tutorFlowLessonFlex(student?.name||'學生',course,report,base,true,nonce));return true;
    }
    if(action==='lesson-send:'+state?.nonce && state?.mode==='lesson-preview'){
      const token=await firebaseAccessToken(env),{workspace}=await loadMonthlyWorkspace(env,token);
      const course=workspace.courses.find(c=>c.id===state.courseId&&c.studentId===state.studentId&&c.date===state.day&&c.status==='completed');
      if(!course){await say('課程已變更或不再是已完成狀態，請重新預覽。');return true;}
      const report=tutorFlowLessonReport(workspace,course.id);
      if(!report){await say('紀錄不存在，請重新預覽。');return true;}
      const student=workspace.students.find(st=>st.id===state.studentId);
      const message=tutorFlowLessonMessage(student?.name||'學生',course,report);
      if(message.length>2000){await say('紀錄過長，請先精簡內容。');return true;}
      const digest=monthlyHex(await monthlyDigest(JSON.stringify([course.id,course.studentId,course.date,report,message])));
      if(digest!==state.reportDigest){await say('TutorFlow 課程紀錄已被修改，請重新預覽。');return true;}
      const binding=await getBoundParent(env,state.studentId,token,workspace);
      if(!binding||binding.lineUserId!==state.recipient){await say('家長綁定已變更，已停止發送。');return true;}
      const logKey=teacherLessonLogKey(env,course.id,digest);
      const existing=await kv.get(logKey,'json');
      if(existing?.status==='sent'){await kv.delete(stateKey);await say('此版本已發送過，不會重複發送。');return true;}
      // Deterministic retry key: LINE can dedupe retries after uncertain network responses.
      const retryKey=await teacherLessonRetryKey(env,course.id,digest);
      try{
        await pushMessage(env,binding.lineUserId,tutorFlowLessonFlex(student?.name||'學生',course,report,base),retryKey);
      }catch(err){
        console.error('Teacher lesson push failed',err?.name||'Error');
        await say('LINE 傳送未成功確認。請稍後重新查看紀錄，勿連續按發送。');return true;
      }
      await kv.put(logKey,JSON.stringify({status:'sent',courseId:course.id,studentId:course.studentId,date:course.date,digest,lineUserId:binding.lineUserId,sentAt:new Date().toISOString()}));
      await kv.delete(stateKey);
      await say('已由 LINE API 受理課程紀錄通知。');return true;
    }
    if(action==='history'){
      const [page,old]=await Promise.all([
        kv.list({prefix:'teacher:notice:'+teacherUid(env)+':',limit:10}),
        listMonthlyHistory(env,teacherUid(env),'')
      ]);
      const records=(await Promise.all(page.keys.map(k=>kv.get(k.name,'json')))).filter(Boolean);
      const lines=records.map(x=>`${x.studentName}｜${x.month}\n${x.status}`);
      if(old.records.length)lines.push('舊月結明細仍可在原管理網頁查詢（不一定有完整狀態）。');
      await say(teacherHistoryCard(records,!!old.records.length,teacherBack()));return true;
    }
    if(action.startsWith('binding-page:') && state?.mode==='bindings'){
      const match=action.match(/^binding-page:([0-9a-f-]{36}):(\d+)$/);
      const requested=match?Number(match[2]):NaN;
      if(!match||match[1]!==state.nonce||!Number.isSafeInteger(requested)||requested<0||requested>500||Math.abs(requested-(state.page||0))!==1||requested>(state.page||0)&&!state.hasNext){
        await say('頁面已過期，請重新開啟綁定管理。');return true;
      }
      const token=await firebaseAccessToken(env);
      const result=await teacherBindingIndexPage(env,token,requested);
      const entries=await teacherVisibleBindingStatuses(env,result.entries);
      const next={mode:'bindings',entries,hasNext:result.hasNext,page:requested,nonce};
      await kv.put(stateKey,JSON.stringify(next),{expirationTtl:600});
      await say(teacherBindingsPageCard(next));return true;
    }
    if(action==='bindings'){
      const token=await firebaseAccessToken(env);
      const result=await teacherBindingIndexPage(env,token,0);
      const entries=await teacherVisibleBindingStatuses(env,result.entries);
      const first={mode:'bindings',entries,hasNext:result.hasNext,page:0,nonce};
      await kv.put(stateKey,JSON.stringify(first),{expirationTtl:600});
      await say(teacherBindingsPageCard(first));return true;
    }
    if(action==='monthly'||/^月結 \d{4}-\d{2}$/.test(text)){
      const explicitMonth=text.startsWith('月結 ')?text.slice(3):null;
      if(explicitMonth&&!/^\d{4}-(0[1-9]|1[0-2])$/.test(explicitMonth)){await say('月份格式不正確。');return true;}
      const currentMonth=taipeiToday().slice(0,7);
      const nextMonth=nextTeacherMonth();
      const token=await firebaseAccessToken(env);
      // Both reads use the same auth token but are independent; run concurrently.
      const [{workspace},students]=await Promise.all([
        loadMonthlyWorkspace(env,token),
        listMonthlyStudents(env,teacherUid(env),token)
      ]);
      const studentById=new Map(workspace.students.map(s=>[s.id,s]));
      const activeStudentIds=new Set(students.map(s=>s.id));
      const indexed=students.filter(s=>studentById.has(s.id));
      const checked=await teacherMapLimited(indexed,4,async s=>{
        const binding=await getBoundParent(env,s.id,token,workspace,activeStudentIds);
        const timing=studentSettlementTiming(studentById.get(s.id));
        const targetMonth=explicitMonth||(timing==='monthEnd'?currentMonth:nextMonth);
        return {...s,bound:!!binding,settlementTiming:timing,month:targetMonth};
      });
      const entries=checked.filter(s=>s.bound);
      const mode='monthly';
      await kv.put(stateKey,JSON.stringify({mode,month:explicitMonth||nextMonth,entries,nonce}),{expirationTtl:600});
      const buttons=entries.slice(0,10).map((s,i)=>teacherButton(Array.from(s.name).slice(0,24).join(''),'tf-teacher:pick:'+nonce+':'+i));
      const subtitle=explicitMonth
        ? explicitMonth+' · 選擇要預覽的學生'
        : '月末月結 '+currentMonth+' ／ 月初月結 '+nextMonth;
      await say(teacherSelectCard(
        '月結管理',
        subtitle,
        entries.slice(0,10).map((entry,i)=>({
          title:entry.name,
          detail:(entry.settlementTiming==='monthEnd'?'月末月結（已完成）':'月初月結')+' · '+entry.month,
          label:buttons[i].action.label,
          data:buttons[i].action.data
        })),
        teacherBack(),
        '切換月份可輸入：月結 YYYY-MM'
      ));return true;
    }
    if(action.startsWith('pick:')&&state?.entries){
      const entry=action.split(':')[1]===state.nonce?state.entries[Number(action.split(':')[2])]:null;if(!entry){await say('操作已逾時，請重新選擇。');return true;}
      const token=await firebaseAccessToken(env),{workspace,revision}=await loadMonthlyWorkspace(env,token);
      if(!workspace.students.some(student=>student.id===entry.id)){
        await say('學生資料已變更，請重新開啟管理選單。');return true;
      }
      const binding=await getBoundParent(env,entry.id,token,workspace);
      if(!binding){await say('目前沒有有效家長綁定。');return true;}
      if(state.mode==='bindings'){
        const profile=await fetch('https://api.line.me/v2/bot/profile/'+encodeURIComponent(binding.lineUserId),{headers:{Authorization:'Bearer '+env.LINE_CHANNEL_ACCESS_TOKEN},redirect:'manual'});
        const name=profile.ok?(await profile.json()).displayName:'無法取得暱稱';
        await kv.put(stateKey,JSON.stringify({mode:'unbind',binding,nonce}),{expirationTtl:600});
        await say(teacherBindingCard(entry.name,name,binding.boundAt,teacherButton('確認解除綁定','tf-teacher:unbind:'+nonce),teacherBack()));return true;
      }
      const targetMonth=entry.month||state.month;
      const statement=tutorFlowStudentMonth(workspace,entry.id,targetMonth);
      const recipient=await previewMonthlyRecipient(env,env.MONTHLY_ADMIN_KEY,statement,revision,token,workspace);
      if(!recipient.ticket||!statement.rows.length){
        await say(!statement.rows.length?(statement.settlementTiming==='monthEnd'?'這個月份沒有已完成的課程。':'沒有課程。'):recipient.message);
        return true;
      }
      await kv.put(stateKey,JSON.stringify({mode:'send',nonce,studentId:entry.id,month:targetMonth,ticket:recipient.ticket,digest:await monthlyStatementDigest(statement)}),{expirationTtl:600});
      if(statement.rows.length>16){await say('課程明細較多，請使用網頁預覽完整資料後發送。');return true;}
      await say(teacherMonthlyPreviewCard(entry.name,targetMonth,recipient.displayName,statement,teacherButton('核對家長並發送','tf-teacher:send:'+nonce),teacherBack()));return true;
    }
    if(action==='send:'+state?.nonce&&state?.mode==='send'){
      const token=await firebaseAccessToken(env),{workspace,revision}=await loadMonthlyWorkspace(env,token);
      const statement=tutorFlowStudentMonth(workspace,state.studentId,state.month);
      if(state.digest!==await monthlyStatementDigest(statement)){await say('課程已變更，請重新預覽。');return true;}
      const res=await sendMonthlyStatement(env,env.MONTHLY_ADMIN_KEY,statement,revision,{ticket:state.ticket,note:''},token,workspace);
      const result=await res.json();
      if(result.accepted){
        await kv.delete(stateKey);
        await say(statement.settlementTiming==='monthEnd'?'LINE API 已受理月末課程與費用確認通知。':'LINE API 已受理時間確認通知。');
      }else await say(result.error||'發送失敗');
      return true;
    }
    if(action==='unbind:'+state?.nonce&&state?.mode==='unbind'){
      const binding=await getBoundParent(env,state.binding.studentId);
      if(!binding||!sameMonthlyBinding(state.binding,binding)){await say('綁定已變更，請重新查詢。');return true;}
      const identity=JSON.stringify([binding.teacherUid,binding.studentId,binding.lineUserId,binding.bindingId??binding.boundAt]);
      await kv.put('monthly:binding-inactive:'+monthlyHex(await monthlyDigest(identity)),JSON.stringify({status:'inactive',reason:'teacher-unbound',retiredAt:new Date().toISOString()}));
      await kv.delete(stateKey);
      try{
        const remaining=await parentActiveBindings(env,binding.lineUserId);
        if(!remaining.length)await unlinkParentRichMenu(env,binding.lineUserId);
      }catch(e){console.error('Parent menu sync after unbind failed',e?.name||'Error');}
      await say('已解除這位學生的綁定；若家長還綁有其他學生，其他綁定不受影響。');return true;
    }
    if(cmd){await say('操作已逾時，請重新開啟教師選單。');return true;}
    return false;
  }catch(e){console.error('Teacher mode failed',e?.name);if(cmd||linking||ownerIsOpening(opening,text)){await say('目前無法完成操作，請稍後再試。');return true;}return false;}
  finally {
    // No student names, LINE IDs or credentials in performance logs.
    console.log('Teacher action timing', {
      operation: data.startsWith('tf-teacher:') ? data.split(':')[1] : (linking ? 'link' : text.startsWith('月結 ') ? 'monthly-month' : 'menu'),
      elapsedMs: Date.now()-teacherStartedAt
    });
  }
}
function ownerIsOpening(opening,text){return opening&&text==='老師選單';}


// ========================================
// 舊家長專屬 Rich Menu：沿用現有 MONTHLY_ADMIN_KEY 與 MONTHLY_BINDINGS
// 新家長繼續使用 OA 原本「查看選單」與五顆 Quick Reply。
// ========================================
function parentRichMenuKey(env) {
  return 'parent:richmenu:' + teacherUid(env);
}
function parentRichMenuLinkedKey(env, userId) {
  return 'parent:richmenu:linked:' + teacherUid(env) + ':' + userId;
}
async function parentRichMenuId(env) {
  return (await env.MONTHLY_BINDINGS?.get(parentRichMenuKey(env))) || null;
}
async function linkParentRichMenu(env, userId, force = false) {
  if (!env.MONTHLY_BINDINGS || !/^U[0-9a-f]{32}$/i.test(userId)) return false;
  const richMenuId = await parentRichMenuId(env);
  if (!richMenuId) return false;
  const k = parentRichMenuLinkedKey(env, userId);
  if (!force && await env.MONTHLY_BINDINGS.get(k) === richMenuId) return true;
  const res = await fetch('https://api.line.me/v2/bot/user/' + encodeURIComponent(userId) + '/richmenu/' + encodeURIComponent(richMenuId), {
    method:'POST', headers:{Authorization:'Bearer ' + env.LINE_CHANNEL_ACCESS_TOKEN}, redirect:'manual'
  });
  if (!res.ok) throw new Error('LINE parent rich menu link HTTP ' + res.status);
  await env.MONTHLY_BINDINGS.put(k, richMenuId);
  return true;
}
async function unlinkParentRichMenu(env, userId) {
  if (!env.MONTHLY_BINDINGS || !/^U[0-9a-f]{32}$/i.test(userId)) return;
  const richMenuId = await parentRichMenuId(env);
  if (!richMenuId) return;
  const url = 'https://api.line.me/v2/bot/user/' + encodeURIComponent(userId) + '/richmenu';
  const headers = {Authorization:'Bearer ' + env.LINE_CHANNEL_ACCESS_TOKEN};
  // Check LINE itself, because bulk linking does not create a per-user KV marker.
  const current = await fetch(url,{method:'GET',headers,redirect:'manual'});
  if(current.status === 404) {await env.MONTHLY_BINDINGS.delete(parentRichMenuLinkedKey(env,userId));return;}
  if(!current.ok) throw new Error('LINE parent rich menu lookup HTTP ' + current.status);
  const linked = (await current.json()).richMenuId;
  if(linked !== richMenuId) return; // Do not unlink an unrelated rich menu.
  const res = await fetch(url,{method:'DELETE',headers,redirect:'manual'});
  if (!res.ok) throw new Error('LINE parent rich menu unlink HTTP ' + res.status);
  await env.MONTHLY_BINDINGS.delete(parentRichMenuLinkedKey(env,userId));
}
async function tryLinkParentRichMenu(env, userId) {
  try { return await linkParentRichMenu(env,userId); }
  catch (err) { console.error('Parent rich menu sync failed',err?.message || 'error'); return false; }
}
async function parentBindingForUser(env,userId, accessToken, workspace) {
  if (!bindingReady(env) || !userId) return null;
  return parentActiveBindings(env,userId,accessToken,workspace);
}
function parentScheduleMonth(delta = 0) {
  const date = new Date(taipeiToday() + 'T12:00:00Z');
  date.setUTCDate(1);date.setUTCMonth(date.getUTCMonth()+delta);
  return date.toISOString().slice(0,7);
}
function parentScheduleCardKey(env, lineUserId) {
  return 'parent:schedule-card:' + teacherUid(env) + ':' + lineUserId;
}
async function handleParentSchedule(event,env,month,previousCardId=null) {
  const id=getUserId(event);
  if(!id||!env.MONTHLY_BINDINGS)return;
  const current=parentScheduleMonth(),next=parentScheduleMonth(1);
  if(month!==current&&month!==next)return;
  const cardKey=parentScheduleCardKey(env,id);
  if(previousCardId!==null&&await env.MONTHLY_BINDINGS.get(cardKey)!==previousCardId)return;
  const newCardId=crypto.randomUUID();
  await env.MONTHLY_BINDINGS.put(cardKey,newCardId);
  try {
    const token=await firebaseAccessToken(env),{workspace}=await loadMonthlyWorkspace(env,token);
    const bindings=await parentBindingForUser(env,id,token,workspace);
    if(!bindings.length){
      try{await unlinkParentRichMenu(env,id);}catch(e){console.error('Invalid parent unlink failed',e?.name||'Error');}
      await reply(env,event.replyToken,{type:'text',text:'目前沒有有效家長綁定，請從新家長選單點選「家長綁定」。'});return;
    }
    const year=Number(month.slice(0,4)),m=Number(month.slice(5,7));
    const startWeekday=new Date(Date.UTC(year,m-1,1)).getUTCDay();
    const daysInMonth=new Date(Date.UTC(year,m,0)).getUTCDate();
    const weekdays=['日','一','二','三','四','五','六'];
    const bubbles=bindings.map((binding)=>{
      const statement=tutorFlowStudentMonth(workspace,binding.studentId,month,{forSchedule:true});
      const courseByDate=new Map();
      for(const c of statement.rows){
        const date=String(c.date).slice(0,10);
        const statuses=courseByDate.get(date)||new Set();
        statuses.add(c.status);
        courseByDate.set(date,statuses);
      }
      const doneCount=statement.rows.filter(c=>c.status==='completed').length;
      const bookedCount=statement.rows.filter(c=>c.status==='scheduled').length;
      const doneColor='#2F7A5A',bookedColor='#C58B2E',mixedColor='#6671A5';
      const calendarRows=[r(weekdays.map(day=>b([t(day,{size:'xs',color:'#809087',align:'center'})],{flex:1,alignItems:'center'})),{spacing:'xs',margin:'md'})];
      const cellCount=Math.ceil((startWeekday+daysInMonth)/7)*7;
      for(let offset=0;offset<cellCount;offset+=7){
        const cells=[];
        for(let i=0;i<7;i++){
          const day=offset+i-startWeekday+1,inMonth=day>=1&&day<=daysInMonth;
          const statuses=inMonth?courseByDate.get(month+'-'+String(day).padStart(2,'0')):null;
          const marked=Boolean(statuses?.size);
          const fill=statuses?.size===2?mixedColor:statuses?.has('completed')?doneColor:bookedColor;
          cells.push(b([t(inMonth?String(day):' ',{size:'sm',align:'center',weight:marked?'bold':'regular',color:marked?'#FFFFFF':'#4D5F55'})],{
            flex:1,justifyContent:'center',alignItems:'center',paddingAll:'6px',cornerRadius:'7px',...(marked?{backgroundColor:fill}:{})
          }));
        }
        calendarRows.push(r(cells,{spacing:'xs',margin:'xs'}));
      }
      // Compact schedule: show recurring weekday/time patterns once, list only departures.
      // Do not infer a regular weekly time from a single occurrence.
      const rows=statement.rows.slice().sort((a,b)=>a.date.localeCompare(b.date)||a.start.localeCompare(b.start));
      const weekdayOf=date=>new Date(date.slice(0,10)+'T12:00:00Z').getUTCDay();
      const byWeekday=new Map();
      for(const lesson of rows){
        const wd=weekdayOf(lesson.date),key=lesson.start+'–'+lesson.end;
        if(!byWeekday.has(wd))byWeekday.set(wd,new Map());
        const counts=byWeekday.get(wd);
        counts.set(key,(counts.get(key)||0)+1);
      }
      const fixedPatterns=new Map();
      for(const [wd,counts] of byWeekday){
        const entries=[...counts.entries()].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0]));
        // Repeated twice or more, and not tied for the most common time.
        if(entries[0]?.[1]>=2&&(entries.length===1||entries[0][1]>entries[1][1]))fixedPatterns.set(wd,entries[0][0]);
      }
      const fixedLines=[...fixedPatterns.entries()].sort((a,b)=>(a[0]+6)%7-(b[0]+6)%7).map(([wd,time])=>
        t('每週'+weekdays[wd]+'　'+time,{size:'sm',color:'#354B3E',margin:'sm'})
      );
      const exceptions=rows.filter(lesson=>fixedPatterns.get(weekdayOf(lesson.date))!==lesson.start+'–'+lesson.end);
      const exceptionLines=exceptions.map(lesson=>r([
        t(lesson.date.slice(5).replace('-','/')+'（'+weekdays[weekdayOf(lesson.date)]+'） '+lesson.start+'–'+lesson.end,{size:'sm',color:'#354B3E',flex:1}),
        t(lesson.status==='completed'?'已完成':'預約中',{size:'xs',color:lesson.status==='completed'?doneColor:bookedColor,weight:'bold',flex:0})
      ],{spacing:'sm',margin:'sm'}));
      const contents=[
        t('Nami家教  /  課程行事曆',{size:'xs',color:'#39715D',weight:'bold'}),
        t(statement.studentName+'｜'+year+' 年 '+m+' 月',{size:'lg',weight:'bold',color:'#233D32',margin:'md'}),
        ...(bindings.length>1?[t('已綁定 '+bindings.length+' 位學生・左右滑動查看',{size:'xs',color:'#64796D',margin:'sm'})]:[]),
        r([
          b([t('已完成',{size:'xs',color:'#617569'}),t(doneCount+' 堂',{size:'lg',color:'#2F7A5A',weight:'bold'})],{flex:1,paddingAll:'12px',backgroundColor:'#EAF4ED',cornerRadius:'10px'}),
          b([t('預約中',{size:'xs',color:'#617569'}),t(bookedCount+' 堂',{size:'lg',color:'#946719',weight:'bold'})],{flex:1,paddingAll:'12px',backgroundColor:'#FFF5DF',cornerRadius:'10px'})
        ],{spacing:'sm',margin:'md'}),
        b(calendarRows,{paddingAll:'4px',spacing:'xs',margin:'lg'}),
        r([b([t(' ',{size:'xxs'})],{width:'10px',height:'10px',backgroundColor:doneColor,cornerRadius:'3px'}),t('已完成',{size:'xs',color:'#617569',flex:1}),b([t(' ',{size:'xxs'})],{width:'10px',height:'10px',backgroundColor:bookedColor,cornerRadius:'3px'}),t('預約中',{size:'xs',color:'#617569',flex:1})],{spacing:'sm',margin:'md'}),
        ...(Array.from(courseByDate.values()).some(statuses=>statuses.size===2)?[t('紫色日期＝同一天有已完成及預約中課程',{size:'xs',color:'#6671A5',margin:'xs'})]:[]),
        {type:'separator',color:'#E5EBE6',margin:'lg'},
        t('固定上課時間',{size:'sm',weight:'bold',color:'#39715D',margin:'md'}),
        ...(fixedLines.length?fixedLines:[t(rows.length?'本月尚無可確認的固定上課時間。':'本月目前沒有已排定的課程。',{size:'sm',color:C.muted,margin:'md'})]),
        ...(exceptionLines.length?[t('其他／異動課程',{size:'sm',weight:'bold',color:'#39715D',margin:'lg'}),...exceptionLines]:[]),
        {type:'separator',color:'#E5EBE6',margin:'lg'},
        r([
          {type:'button',style:month===current?'primary':'secondary',height:'sm',...(month===current?{color:'#2F7A5A'}:{}),action:{type:'postback',label:'本月',data:'parent_schedule:'+current+':v:'+newCardId}},
          {type:'button',style:month===next?'primary':'secondary',height:'sm',...(month===next?{color:'#2F7A5A'}:{}),action:{type:'postback',label:'下月',data:'parent_schedule:'+next+':v:'+newCardId}}
        ],{spacing:'sm'}),
        t('課程時間以老師最新安排為準。',{size:'xs',color:'#88958C',margin:'md'})
      ];
      return {type:'bubble',size:'mega',body:b(contents,{paddingAll:'16px',backgroundColor:'#FFFFFF',spacing:'xs'})};
    });
    await reply(env,event.replyToken,{type:'flex',altText:month+' 課程行事曆（'+bindings.length+' 位學生）',contents:bubbles.length===1?bubbles[0]:{type:'carousel',contents:bubbles}});
  } catch(e){console.error('Parent schedule read failed',e?.name||'Error');await reply(env,event.replyToken,{type:'text',text:'課表暫時無法讀取，請稍後再試。'});}
}
function parentRichMenuPage() {
  const nonce=crypto.randomUUID();
  const html=`<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>TutorFlow 舊家長圖文選單</title><style nonce="${nonce}">*{box-sizing:border-box}body{background:#F5F8F5;color:#253E33;font:15px/1.7 system-ui,-apple-system,"Noto Sans TC",sans-serif;max-width:680px;margin:32px auto;padding:30px;border:1px solid #E5ECE7;border-radius:20px;box-shadow:0 10px 30px #24443210}h1{font-size:25px;letter-spacing:-.03em;margin:0 0 14px}label{display:block;font-size:13px;font-weight:650;color:#58725F}input,button{box-sizing:border-box;padding:12px;margin:9px 0;width:100%;font:inherit;border-radius:10px}input{border:1px solid #CFDDD2}button{background:#39715D;color:#fff;border:0;font-weight:650;cursor:pointer}button:nth-of-type(2){background:#EAF2EC;color:#39715D}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#F2F7F3;padding:15px;border-radius:12px}p{line-height:1.7;color:#687969}@media(max-width:700px){body{margin:12px;padding:20px}}</style><h1>舊家長圖文選單設定</h1><p>不會改動你目前新家長的「查看選單」或 Quick Reply。請上傳提供的 2500 × 843 PNG；沿用既有 MONTHLY_ADMIN_KEY，無須新增任何金鑰。</p><label>現有月結管理密鑰<input type="password" id="key" autocomplete="off"></label><label>舊家長圖文選單 PNG<input type="file" id="image" accept="image/png"></label><button id="setup">① 建立舊家長圖文選單</button><button id="sync">② 套用至目前已綁定家長</button><pre id="out">請先備份目前 Worker，再依序操作。</pre><script nonce="${nonce}">const e=id=>document.getElementById(id);let busy=false;async function run(path,body,kind){if(busy)return;busy=true;try{const r=await fetch(path,{method:'POST',headers:{Authorization:'Bearer '+e('key').value,...(kind==='json'?{'Content-Type':'application/json'}:{})},body});const j=await r.json();if(!r.ok)throw Error(j.error||'HTTP '+r.status);return j;}finally{busy=false;}}e('setup').onclick=async()=>{const file=e('image').files[0];if(!file){e('out').textContent='請選擇提供的 PNG 圖片';return;}if(!confirm('建立新圖文選單？既有家長需重新同步才會看到新版。'))return;try{const fd=new FormData();fd.append('image',file);const j=await run('/admin/parent-richmenu/setup',fd);e('out').textContent='建立成功！RichMenu ID：'+j.richMenuId+'\\n請按第二顆按鈕同步家長。';}catch(err){e('out').textContent=err.message;}};e('sync').onclick=async()=>{if(busy)return;let cursor='',total=0,scanned=0;try{do{const j=await run('/admin/parent-richmenu/sync',JSON.stringify({cursor}),'json');total+=j.linked;scanned+=j.checked;cursor=j.cursor||'';e('out').textContent='已檢查 '+scanned+' 位綁定資料，已要求 LINE 套用 '+total+' 位'+(cursor?'，繼續同步中…':'。完成！');}while(cursor);}catch(err){e('out').textContent+='\\n同步遇到錯誤：'+err.message;}};</script></html>`;
  return new Response(html,{headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'none'; script-src 'nonce-"+nonce+"'; style-src 'nonce-"+nonce+"'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'"}});
}
async function parentRichMenuAdmin(request,env,pathname) {
  if(request.method !== 'POST') return jsonReply({error:'Method Not Allowed'},405);
  if (!env.MONTHLY_BINDINGS || !env.MONTHLY_ADMIN_KEY || env.MONTHLY_ADMIN_KEY.length<32 || !await verifyAdmin(request,env.MONTHLY_ADMIN_KEY)) return jsonReply({error:'請輸入原本的 MONTHLY_ADMIN_KEY。'},403);
  const origin=request.headers.get('Origin');if(origin&&origin!==new URL(request.url).origin)return jsonReply({error:'來源不符'},403);
  if(pathname.endsWith('/setup')) {
    const fd=await request.formData().catch(()=>null), image=fd?.get('image');
    if(!image || image.type !== 'image/png' || image.size<1000 || image.size>1024*1024)return jsonReply({error:'請使用 1 MB 以下的 PNG 圖文選單圖片。'},400);
    const bytes=await image.arrayBuffer(), view=new DataView(bytes);
    if(view.getUint32(0)!==0x89504e47 || view.getUint32(4)!==0x0d0a1a0a || view.getUint32(16)!==2500 || view.getUint32(20)!==843)return jsonReply({error:'PNG 必須為 2500 × 843 像素。'},400);
    const descriptor={size:{width:2500,height:843},selected:true,name:'TutorFlow 舊家長',chatBarText:'家長服務',areas:[
      {bounds:{x:0,y:0,width:1250,height:843},action:{type:'postback',data:'parent_schedule'}},
      {bounds:{x:1250,y:0,width:1250,height:843},action:{type:'postback',data:'menu_policy'}}
    ]};
    const headers={Authorization:'Bearer '+env.LINE_CHANNEL_ACCESS_TOKEN,'Content-Type':'application/json'};
    const created=await fetch('https://api.line.me/v2/bot/richmenu',{method:'POST',headers,body:JSON.stringify(descriptor),redirect:'manual'});
    if(!created.ok)return jsonReply({error:'LINE 建立選單失敗（HTTP '+created.status+'）。'},502);
    const data=await created.json();
    const uploaded=await fetch('https://api-data.line.me/v2/bot/richmenu/'+encodeURIComponent(data.richMenuId)+'/content',{method:'POST',headers:{Authorization:'Bearer '+env.LINE_CHANNEL_ACCESS_TOKEN,'Content-Type':'image/png'},body:bytes,redirect:'manual'});
    if(!uploaded.ok) {
      await fetch('https://api.line.me/v2/bot/richmenu/'+encodeURIComponent(data.richMenuId),{method:'DELETE',headers:{Authorization:'Bearer '+env.LINE_CHANNEL_ACCESS_TOKEN}}).catch(()=>{});
      return jsonReply({error:'LINE 圖片上傳失敗（HTTP '+uploaded.status+'），未更動既有設定。'},502);
    }
    await env.MONTHLY_BINDINGS.put(parentRichMenuKey(env),data.richMenuId);
    return jsonReply({richMenuId:data.richMenuId,message:'建立完成。請同步既有家長。'});
  }
  if(pathname.endsWith('/sync')) {
    const richMenuId=await parentRichMenuId(env);
    if(!richMenuId)return jsonReply({error:'請先建立圖文選單。'},400);
    const input=await request.json().catch(()=>({}));
    const cursor=typeof input?.cursor==='string'&&input.cursor.length<500?input.cursor:undefined;
    const listing=await env.MONTHLY_BINDINGS.list({prefix:'monthly:parent:'+teacherUid(env)+':',limit:20,...(cursor?{cursor}:{})});
    if(!listing.keys.length)return jsonReply({linked:0,checked:0,cursor:listing.list_complete?'':listing.cursor||''});
    const token=await firebaseAccessToken(env),{workspace}=await loadMonthlyWorkspace(env,token);
    const ids=[];
    for(const row of listing.keys){const userId=row.name.split(':').at(-1);if(!/^U[0-9a-f]{32}$/i.test(userId))continue;
      try{if((await parentBindingForUser(env,userId,token,workspace))?.length)ids.push(userId);}catch(e){console.error('Parent sync skipped',e?.name||'Error');}}
    if(ids.length){
      const response=await fetch('https://api.line.me/v2/bot/richmenu/bulk/link',{method:'POST',headers:{Authorization:'Bearer '+env.LINE_CHANNEL_ACCESS_TOKEN,'Content-Type':'application/json'},body:JSON.stringify({richMenuId,userIds:ids}),redirect:'manual'});
      if(response.status!==202)return jsonReply({error:'LINE 批次套用失敗（HTTP '+response.status+'），請重新執行。'},502);
      // Async bulk link is accepted, not guaranteed to have completed yet.
    }
    return jsonReply({linked:ids.length,checked:listing.keys.length,cursor:listing.list_complete?'':listing.cursor||''});
  }
  return jsonReply({error:'未知操作'},404);
}
// ========================================
// 明日上課提醒（Cloudflare Cron Trigger：建議 */15 * * * *，每 15 分鐘檢查一次）
// 前一天同一時間（開課前 24 小時）自動提醒，僅發送給已完成有效綁定之家長。
// ========================================
const REMINDER_24H_MIN_MS = (23 * 60 + 30) * 60 * 1000;
const REMINDER_24H_MAX_MS = (24 * 60 + 2) * 60 * 1000;
function courseStartTimestampMs(course) {
  if (!course || !/^\d{4}-\d{2}-\d{2}$/.test(course.date || "") ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(course.start || "")) {
    return NaN;
  }
  return Date.parse(course.date + "T" + course.start + ":00+08:00");
}
function tomorrowReminderFlex(studentName, date, courses) {
  const rows = courses.flatMap((course, index) => {
    const timeText = (course.start || "") + "–" + (course.end || "");
    const block = b([
      t(timeText, {size: "lg", weight: "bold", color: C.deep})
    ], {backgroundColor: C.mint, cornerRadius: "10px", paddingAll: "12px", margin: index ? "sm" : "md"});
    return [block];
  });
  return {
    type: "flex",
    altText: "明日上課提醒｜" + studentName + " " + formatDate(date),
    contents: {
      type: "bubble",
      size: "mega",
      body: b([
        t("Nami家教  /  明日上課提醒", {size: "xs", weight: "bold", color: C.green}),
        t(studentName + "｜" + formatDate(date), {size: "xl", weight: "bold", color: C.deep, margin: "sm"}),
        t("提醒您明天此時段有安排家教課程：", {size: "sm", color: C.muted, margin: "sm"}),
        sep("lg"),
        ...rows,
        sep("lg"),
        t("請學生提前準備好教材與作業。如需請假或調整時間，請提前聯繫老師。", {size: "xs", color: C.muted, margin: "md"})
      ], {backgroundColor: C.white, paddingAll: "18px", spacing: "xs"})
    }
  };
}
async function tomorrowReminderRetryKey(uid, date, studentId, digest) {
  const bytes = (await monthlyDigest("tomorrow-reminder:" + uid + ":" + date + ":" + studentId + ":" + digest)).slice(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = monthlyHex(bytes);
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join("-");
}
async function sendTomorrowReminders(env, nowMs = Date.now()) {
  if (!bindingReady(env) || !env.LINE_CHANNEL_ACCESS_TOKEN) return {sent: 0, skipped: 0, failed: 0};
  const uid = teacherUid(env);
  const accessToken = await firebaseAccessToken(env);
  const [{workspace}, students] = await Promise.all([
    loadMonthlyWorkspace(env, accessToken, uid),
    listMonthlyStudents(env, uid, accessToken)
  ]);
  const activeStudentIds = new Set(students.map(s => s.id));
  const studentById = new Map(workspace.students.map(s => [s.id, s]));
  const buckets = new Map();
  for (const course of workspace.courses) {
    if (!course || course.status !== "scheduled") continue;
    if (typeof course.studentId !== "string" || !activeStudentIds.has(course.studentId)) continue;
    const startMs = courseStartTimestampMs(course);
    if (!Number.isFinite(startMs)) continue;
    const diffMs = startMs - nowMs;
    if (diffMs < REMINDER_24H_MIN_MS || diffMs > REMINDER_24H_MAX_MS) continue;
    const key = course.studentId + ":" + course.date;
    if (!buckets.has(key)) buckets.set(key, {studentId: course.studentId, date: course.date, courses: []});
    buckets.get(key).courses.push(course);
  }
  let sent = 0;
  let skipped = 0;
  let failed = 0;
  for (const {studentId, date, courses: list} of buckets.values()) {
    try {
      const binding = await getBoundParent(env, studentId, accessToken, workspace, activeStudentIds);
      if (!binding) {
        skipped++;
        continue;
      }
      const courses = list.slice().sort((a, b) => String(a.start || "").localeCompare(String(b.start || "")) || String(a.id || "").localeCompare(String(b.id || "")));
      const pendingCourses = [];
      const pendingDigests = [];
      for (const course of courses) {
        const digest = monthlyHex(await monthlyDigest(JSON.stringify(
          [course.id, course.date, course.start || "", course.end || "", course.title || "", course.location || ""]
        )));
        const logKey = "reminder:24h:" + uid + ":" + course.id + ":" + digest;
        if (!await env.MONTHLY_BINDINGS.get(logKey)) {
          pendingCourses.push(course);
          pendingDigests.push({logKey, digest, course});
        }
      }
      if (!pendingCourses.length) {
        skipped++;
        continue;
      }
      const batchDigest = monthlyHex(await monthlyDigest(JSON.stringify(pendingDigests.map(x => x.digest))));
      const studentName = studentById.get(studentId)?.name || pendingCourses[0]?.studentNameSnapshot || "學生";
      const retryKey = await tomorrowReminderRetryKey(uid, date, studentId, batchDigest);
      await pushMessage(env, binding.lineUserId, tomorrowReminderFlex(studentName, date, pendingCourses), retryKey);
      const sentAt = new Date(nowMs).toISOString();
      await Promise.all(pendingDigests.map(({logKey, course}) =>
        env.MONTHLY_BINDINGS.put(logKey, JSON.stringify({
          status: "sent", studentId, courseId: course.id, date, sentAt
        }), {expirationTtl: 3 * 24 * 60 * 60})
      ));
      sent++;
    } catch (error) {
      failed++;
      console.error("Tomorrow reminder failed", {code: error?.code || error?.name || "Error"});
    }
  }
  console.log("Tomorrow reminders finished", {matchedBuckets: buckets.size, sent, skipped, failed});
  return {matchedBuckets: buckets.size, sent, skipped, failed};
}
