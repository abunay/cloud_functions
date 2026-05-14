/**
 * Import function triggers from their respective submodules:
 *
 * See a full list of supported triggers at https://firebase.google.com/docs/functions
 */
const { onCall } = require("firebase-functions/v2/https");
const { onDocumentCreated, onDocumentUpdated } = require("firebase-functions/v2/firestore");
const functions = require("firebase-functions");
const admin = require("firebase-admin");
const cors = require("cors");
const twilio = require("twilio");
const ANDROID_CHANNEL_ID = "taxigo_orders_loud";// Debe existir en tu app
const ANDROID_SOUND = "taxigo_new_order";          // Nombre en res/raw, sin extensión
const IOS_SOUND = "taxigo_new_order.caf";          // (si tienes iOS) incluido en bundle

admin.initializeApp();

/* ========= Helpers tokens por driver ========= */
function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function dedupeTokenPairs(pairs) {
  // pairs: [{ token, ref? }]
  const map = new Map(); // token -> ref
  for (const p of pairs) {
    if (p && p.token) map.set(p.token, p.ref || null);
  }
  return Array.from(map.entries()).map(([token, ref]) => ({ token, ref }));
}

async function getTokensForDrivers(db, driverDocs) {
  // Lee tokens top-level (legacy) + subcolección device_tokens (nuevo)
  const pairs = [];

  // Hacemos lecturas de subcolección en paralelo por driver
  await Promise.all(
    driverDocs.map(async (d) => {
      const driverId = d.id;
      const v = d.data() || {};

      // Legacy: campos sueltos por compatibilidad (si aún los tienes)
      const legacy = v.fcmToken || v.token || v.fcm;
      if (legacy) {
        pairs.push({
          token: String(legacy),
          // Podría no existir doc en subcolección; ref null no daña
          ref: null,
        });
      }

      // Nuevo: subcolección /device_tokens
      try {
        const snap = await db
          .collection("driversTaxiGo")
          .doc(driverId)
          .collection("device_tokens")
          .get();
        snap.forEach((tDoc) => {
          const tv = tDoc.data() || {};
          if (tv.token && tv.isActive !== false) {
            pairs.push({ token: String(tv.token), ref: tDoc.ref });
          }
        });
      } catch (e) {
        console.log(`device_tokens read error for ${driverId}:`, e.message);
      }
    })
  );

  return dedupeTokenPairs(pairs);
}

/* ========= CORS (si lo necesitas global) ========= */
const corsHandler = cors({
  origin: true, // Allows all origins
});

/* =======================================
 * DELETE USER
 * ======================================= */
exports.deleteUser = functions.https.onRequest(async (request, response) => {
  const cors = require("cors")({ origin: true });

  cors(request, response, async () => {
    const {
      data: { userId },
    } = request.body;
    const errors = [];
    let successCount = 0;

    // 1. Validate userId
    if (!userId || typeof userId !== "string" || userId.length > 128) {
      return response.status(400).json({
        data: { error: "Invalid userId" },
      });
    }

    // 2. Independent deletion operations
    try {
      // A. Delete Auth user
      try {
        await admin.auth().deleteUser(userId);
        successCount++;
        functions.logger.log(`Auth user ${userId} deleted`);
      } catch (authError) {
        errors.push(`Auth deletion failed: ${authError.message}`);
      }

      // B. Delete Firestore doc
      try {
        await admin.firestore().collection("g_user").doc(userId).delete();
        successCount++;
        functions.logger.log(`Firestore doc for ${userId} deleted`);
      } catch (firestoreError) {
        errors.push(`Firestore deletion failed: ${firestoreError.message}`);
      }

      // C. Delete Storage files
      const bucket = admin.storage().bucket();

      // Profile image
      try {
        await bucket.file(`users/profile_image/${userId}`).delete();
        successCount++;
        functions.logger.log(`Profile image for ${userId} deleted`);
      } catch (profileImageError) {
        if (profileImageError.code !== 404) {
          errors.push(`Profile image deletion failed: ${profileImageError.message}`);
        }
      }

      // Recorded audio folder
      try {
        const [files] = await bucket.getFiles({ prefix: `users/recorded_audio/${userId}/` });
        await Promise.all(files.map((file) => file.delete()));
        successCount++;
        functions.logger.log(`Audio folder for ${userId} deleted (${files.length} files)`);
      } catch (audioError) {
        errors.push(`Audio folder deletion failed: ${audioError.message}`);
      }

      // 3. Final response (wrapped in 'data')
      response.status(200).json({
        data: {
          success: successCount > 0,
          operationsAttempted: 4,
          operationsSucceeded: successCount,
          errors: errors.length > 0 ? errors : null,
          message: errors.length > 0
            ? "Completed with partial failures"
            : "All data deleted successfully",
        },
      });
    } catch (unexpectedError) {
      response.status(500).json({
        data: {
          error: `Critical failure: ${unexpectedError.message}`,
          details: errors,
        },
      });
    }
  });
});

/* =======================================
 * SEND PUSH (genérica v1 onCall)
 * ======================================= */
exports.sendPushNotification = functions.https.onCall(async (data, context) => {
  // Soporta cliente que envía { token, ... } (v1) o { data: { token, ... } } (v2 estilo)
  const payload = data?.data ?? data ?? {};
  const { token, title, body, tripID } = payload;

  console.log("Payload recibido:", payload);

  if (!token || !title || !body) {
    throw new functions.https.HttpsError(
      "invalid-argument",
      "Faltan campos obligatorios: token, title, body"
    );
  }

  const message = {
    token,
    notification: { title, body },
    android: {
      notification: {
        sound: "default",
        channelId: "taxigo_default_channel", // canal existente en tu app
      },
    },
    apns: { payload: { aps: { sound: "default" } } },
    data: { tripID: tripID ?? "no-trip-id" },
  };

  try {
    const response = await admin.messaging().send(message);
    console.log("✅ Notificación enviada con éxito:", response);
    return { success: true, response };
  } catch (error) {
    console.error("❌ Error enviando notificación:", error);
    throw new functions.https.HttpsError("internal", error.message);
  }
});

/* =======================================
 * OTP via WhatsApp (v2 onCall)
 * ======================================= */
exports.sendOtpViaWhatsApp = onCall(async (data, context) => {
  const twilioSid = process.env.TWILIO_SID; // Usar variable de entorno
  const twilioAuthToken = "31d8e6cd72be037408f12d9f2c29da31"; // TODO: mover a secrets
  const whatsappNumber = "whatsapp:+15557239628"; //whatsapp:+14155238886
  console.log("Values", twilioSid, twilioAuthToken);

  const client = new twilio(twilioSid, twilioAuthToken);

  const phone = data.data.phone;
  console.log("Phone: ", phone);

  if (!phone) {
    throw new Error("Phone number is required");
  }

  const otp = Math.floor(100000 + Math.random() * 900000).toString();
  const message = `\uD83D\uDD10 Tu código de verificación es: *${otp}*`;

  try {
    const response = await client.messages.create({
      from: whatsappNumber,
      to: `whatsapp:${phone}`,
      body: message,
    });

    // Store OTP in Firestore with timestamp
    await admin.firestore().collection("otps").doc(phone).set({
      otp,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    return {
      success: true,
      message: "Código OTP enviado vía WhatsApp.",
      sid: response.sid,
    };
  } catch (error) {
    console.error("WhatsApp send error:", error);
    throw new functions.https.HttpsError("Failed to send OTP via WhatsApp");
  }
});

/* =======================================
 * Custom Token por teléfono (v2 onCall)
 * ======================================= */
exports.getAuthCustomToken = onCall(async (data, context) => {
  const { phone } = data.data;

  if (!phone || typeof phone !== "string" || !phone.match(/^\+\d{10,15}$/)) {
    throw new functions.https.HttpsError(
      "invalid-argument",
      "Número de teléfono inválido. Debe estar en formato internacional, por ejemplo: +12345678900"
    );
  }

  try {
    let userRecord;

    // Intentar obtener el usuario por número
    try {
      userRecord = await admin.auth().getUserByPhoneNumber(phone);
    } catch (err) {
      // Si el usuario no existe, lo creamos
      if (err.code === "auth/user-not-found") {
        userRecord = await admin.auth().createUser({ phoneNumber: phone });
      } else {
        throw new functions.https.HttpsError(
          "unknown",
          "Error al verificar el usuario: " + err.message
        );
      }
    }

    // Generar token personalizado
    const customToken = await admin.auth().createCustomToken(userRecord.uid);

    return { success: true, customToken };
  } catch (error) {
    console.error("Error en getAuthCustomToken:", error);
    throw new functions.https.HttpsError("internal", "Error al generar el token: " + error.message);
  }
});

/* =======================================
 * Verificar OTP (v2 onCall)
 * ======================================= */
exports.verifyOtpCode = onCall(async (data, context) => {
  const { phone, otp } = data.data;
  console.log("DEBUGGING 1: ", data.data, phone, otp);

  const doc = await admin.firestore().collection("otps").doc(phone).get();
  console.log("DEBUGGING 2: ", doc);

  if (!doc.exists || doc.data().otp !== otp) {
    console.log("DEBUGGING 3: ");
    throw new functions.https.HttpsError("permission-denied", "Invalid OTP");
  }

  // Optional: Check for OTP expiration (e.g., 5 mins)
  const now = new Date();
  const createdAt = doc.data().createdAt?.toDate();
  const diffInMinutes = (now - createdAt) / 60000;
  console.log("DEBUGGING 4: ");
  if (diffInMinutes > 5) {
    throw new functions.https.HttpsError("deadline-exceeded", "OTP expired");
  }
  console.log("DEBUGGING 5: ", doc);

  // Delete OTP after verification
  await admin.firestore().collection("otps").doc(phone).delete();
  console.log("DEBUGGING 6: ", doc);

  // Get or create Firebase Auth user and return a custom token
  let userRecord;
  try {
    userRecord = await admin.auth().getUserByPhoneNumber(phone);
    console.log("DEBUGGING 7: ", doc);
  } catch (e) {
    // If user does not exist, create one
    userRecord = await admin.auth().createUser({ phoneNumber: phone });
  }
  console.log("DEBUGGING 8: ");
  const customToken = await admin.auth().createCustomToken(userRecord.uid);
  console.log("DEBUGGING 9: ");
  return { success: true, customToken };
});

/* =======================================
 * Testeando Twilio (v2 onCall)
 * ======================================= */
exports.testeando = onCall(async (data, context) => {
  const twilioSid = process.env.TWILIO_SID; // Accede a la variable de entorno TWILIO_SID
  const twilioAuthToken = process.env.TWILIO_AUTH_TOKEN;
  const whatsappNumber = "whatsapp:+593967340047";
  console.log("Values", twilioSid, twilioAuthToken);

  const client = new twilio(twilioSid, twilioAuthToken);

  const phone = data.data.phone;
  console.log("Phone: ", phone);

  return {
    values: phone,
    cred: twilioSid,
  };
});

/* =======================================
 * Push al PASAJERO cuando el conductor llega
 * ======================================= */
exports.notifyOnArrivedStatus = onDocumentUpdated("chat_requests/{chatId}", async (event) => {
  const beforeData = event.data.before.data();
  const afterData = event.data.after.data();

  const previousStatus = String(beforeData.status || "").toLowerCase();
  const newStatus = String(afterData.status || "").toLowerCase();

  if (previousStatus !== "arrived" && newStatus === "arrived") {
    const passengerToken = afterData.passengerToken;
    const chatId = event.params.chatId;

    if (!passengerToken) {
      console.log("🚫 No token available for passenger.");
      return;
    }

    const message = {
      token: passengerToken,
      notification: {
        title: "¡Tu taxi ha llegado!",
        body: "El conductor está esperando en tu ubicación.",
      },
      data: {
        type: "chat",
        chatId: String(chatId),
        route: "/chat_conversation", // 👈 ruta directa al chat
        click_action: "FLUTTER_NOTIFICATION_CLICK",
      },
      android: {
        notification: {
          sound: "default",
          channelId: "taxigo_default_channel",
        },
        ttl: 600000,                 // 10 min
        collapseKey: `arrived_${chatId}`,
      },
      apns: {
        headers: {
          "apns-expiration": String(Math.floor(Date.now() / 1000) + 600)
        },
        payload: {
          aps: { sound: "default" },
        },
      },
    };

    try {
      const response = await admin.messaging().send(message);
      console.log("✅ Notificación enviada:", response);
    } catch (error) {
      console.error("❌ Error al enviar notificación:", error);
    }
  }
});

/* =======================================
 * Push a CONDUCTORES ONLINE y DISPONIBLES
 * cuando se crea un pedido 'pending'
 * ======================================= */
exports.notifyNewOrderOnCreate = onDocumentCreated("chat_requests/{chatId}", async (event) => {
  const after = event.data?.data();
  if (!after) return;

  const db = admin.firestore();
  const chatId = event.params.chatId;

  // Evita duplicados si el trigger reintenta
  if (after.pushNewOrderNotified === true) {
    console.log("🔁 Ya notificado previamente, omitido.");
    return;
  }

  // Solo pedidos en 'pending'
  const status = String(after.status || "").toLowerCase();
  if (status !== "pending") {
    console.log(`ℹ️ status=${after.status}, no se envía push.`);
    return;
  }

  // Conductores en línea + disponibles
  const qSnap = await db
    .collection("driversTaxiGo")
    .where("appOnline", "==", true)
    .where("workState", "in", ["available", "idle"])
    .limit(500)
    .get();

  if (qSnap.empty) {
    console.log("🚫 No hay conductores online/disponibles.");
    return;
  }

  // Junta tokens (legacy + /device_tokens) y deduplica
  const tokenPairs = await getTokensForDrivers(db, qSnap.docs);
  const tokens = tokenPairs.map((p) => p.token);
  const tokenRefByToken = new Map(tokenPairs.map((p) => [p.token, p.ref]));

  if (tokens.length === 0) {
    console.log("🚫 No hay tokens FCM para conductores.");
    return;
  }

  // Texto de la notificación
  const body =
    after.message?.toString() ||
    after.summary?.toString() ||
    "TaxiGo: tienes un nuevo pedido cerca";

  // 👇 CLAVE: incluir 'notification' (para que Android/iOS muestren banner y SUENE)
  const basePayload = {
    notification: {
      title: "Nuevo pedido cercano",
      body,
    },
    data: {
      type: "incoming_ride",
      chatId: String(chatId),
      summary: String(body),
      passengerName: String(after.passengerName || ""),
      route: "/home_driver",
      click_action: "FLUTTER_NOTIFICATION_CLICK",
    },
    android: {
      priority: "high",
      ttl: 120000,
      notification: {
        channelId: ANDROID_CHANNEL_ID,
        sound: ANDROID_SOUND,
        defaultVibrateTimings: true,
        notificationCount: 1,
      },
    },
    apns: {
      headers: { "apns-priority": "10" }, // 10 = alert
      payload: {
        aps: { sound: IOS_SOUND },
      },
    },
  };

  // Envía en lotes y purga tokens inválidos
  const CHUNK = 500;
  let success = 0, failure = 0;

  for (let i = 0; i < tokens.length; i += CHUNK) {
    const slice = tokens.slice(i, i + CHUNK);
    const resp = await admin.messaging().sendEachForMulticast({
      tokens: slice,
      ...basePayload,
    });

    success += resp.successCount;
    failure += resp.failureCount;

    await Promise.all(resp.responses.map(async (r, idx) => {
      if (r.success) return;
      const errCode = r.error?.code || "";
      const t = slice[idx];
      if (
        errCode === "messaging/registration-token-not-registered" ||
        errCode === "messaging/invalid-registration-token"
      ) {
        const ref = tokenRefByToken.get(t);
        if (ref) { try { await ref.delete(); } catch (_) {} }
        console.log(`🧹 Token inválido purgado: ${t}`);
      } else {
        console.log(`⚠️ FCM error token=${t}:`, errCode);
      }
    }));

    console.log(`Lote => OK=${resp.successCount} FAIL=${resp.failureCount}`);
  }

  if (success > 0) {
    await db.collection("chat_requests").doc(chatId).set(
      {
        pushNewOrderNotified: true,
        pushNewOrderNotifiedAt: admin.firestore.FieldValue.serverTimestamp(),
        notifiedDriversCount: success,
      },
      { merge: true }
    );
  }

  console.log(`✅ Total enviados=${success}, fallidos=${failure}`);
});

// 🚀 NUEVO: Re-notificar cuando el MISMO pedido vuelve a 'pending' (reintento)
exports.notifyNewOrderOnPendingUpdate = onDocumentUpdated("chat_requests/{chatId}", async (event) => {
  const before = event.data?.before.data();
  const after  = event.data?.after.data();
  if (!before || !after) return;

  const prev = String(before.status || "").toLowerCase();
  const next = String(after.status  || "").toLowerCase();

  // Solo si hubo transición hacia 'pending'
  if (prev === next || next !== "pending") return;

  const db = admin.firestore();
  const chatId = event.params.chatId;

  // Debounce anti-spam: si notificamos hace < 10s, no reenviar
  const lastAt = after.lastPendingNotifiedAt?.toMillis?.() || 0;
  if (Date.now() - lastAt < 10_000) {
    console.log(`⏱️ Debounce: ya se notificó hace <10s (${chatId})`);
    return;
  }

  // Recolectar conductores disponibles
  const qSnap = await db.collection("driversTaxiGo")
    .where("appOnline", "==", true)
    .where("workState", "in", ["available", "idle"])
    .limit(500)
    .get();

  if (qSnap.empty) {
    console.log("🚫 No hay conductores online/disponibles.");
    return;
  }

  // Tokens (legacy + /device_tokens), dedupe
  const tokenPairs = await getTokensForDrivers(db, qSnap.docs);
  const tokens = tokenPairs.map(p => p.token);
  const tokenRefByToken = new Map(tokenPairs.map(p => [p.token, p.ref]));
  if (!tokens.length) { console.log("🚫 Sin tokens FCM."); return; }

  // Texto
  const body =
    after.message?.toString() ||
    after.summary?.toString() ||
    "TaxiGo: tienes un nuevo pedido cerca";

  // 🔔 Notificación + canal/sonido (igual que onCreate)
  const payload = {
    notification: { title: "Nuevo pedido cercano", body },
    data: {
      type: "incoming_ride",
      chatId: String(chatId),
      summary: String(body),
      passengerName: String(after.passengerName || ""),
      route: "/home_driver",
      click_action: "FLUTTER_NOTIFICATION_CLICK",
      attempt: String((after.pendingAttempt || 0) + 1), // métrica opcional
    },
    android: {
      priority: "high",
      ttl: 120000,
      notification: {
        channelId: ANDROID_CHANNEL_ID,
        sound: ANDROID_SOUND,
        defaultVibrateTimings: true,
        notificationCount: 1,
        // tag: `new_order_${chatId}_${(after.pendingAttempt || 0) + 1}`, // opcional
      },
    },
    apns: {
      headers: { "apns-priority": "10" },
      payload: { aps: { sound: IOS_SOUND } },
    },
  };

  // Envío en lotes + limpieza de tokens inválidos
  const CHUNK = 500;
  let ok = 0, fail = 0;
  for (let i = 0; i < tokens.length; i += CHUNK) {
    const slice = tokens.slice(i, i + CHUNK);
    const resp = await admin.messaging().sendEachForMulticast({ tokens: slice, ...payload });
    ok += resp.successCount; fail += resp.failureCount;

    await Promise.all(resp.responses.map(async (r, idx) => {
      if (r.success) return;
      const code = r.error?.code || ""; const tk = slice[idx];
      if (code === "messaging/registration-token-not-registered" || code === "messaging/invalid-registration-token") {
        const ref = tokenRefByToken.get(tk); if (ref) { try { await ref.delete(); } catch {} }
        console.log(`🧹 Token inválido purgado: ${tk}`);
      } else {
        console.log(`⚠️ FCM error token=${tk}:`, code);
      }
    }));
  }

  // Marca timestamp de notificación y aumenta contador de intentos
  await db.collection("chat_requests").doc(chatId).set({
    lastPendingNotifiedAt: admin.firestore.FieldValue.serverTimestamp(),
    pendingAttempt: (after.pendingAttempt || 0) + 1,
  }, { merge: true });

  console.log(`✅ Update->pending: enviados=${ok}, fallidos=${fail}, chat=${chatId}`);
});



/* =======================================
 * Sync disponibilidad del CONDUCTOR
 * según status del chat (accepted/arrived/ontheway => busy)
 * ======================================= */
exports.syncDriverWorkStateOnChatStatus = onDocumentUpdated("chat_requests/{chatId}", async (event) => {
  const before = event.data?.before.data();
  const after  = event.data?.after.data();
  if (!before || !after) return;

  if (before.status === after.status) return;

  const driverId = after.driverId || before.driverId;
  if (!driverId) return;

  const busyStatuses = new Set(["accepted", "arrived", "ontheway", "Onboard", "onboard"]);
  const nextWorkState = busyStatuses.has(String(after.status)) ? "busy" : "available";

  await admin.firestore().collection("driversTaxiGo").doc(driverId).set(
    { workState: nextWorkState },
    { merge: true }
  );

  console.log(`🧭 Driver ${driverId} => workState=${nextWorkState} (status=${after.status})`);
});

/* =====================================================================
 * >>> NUEVO: Notificar a ADMIN/SUPERADMIN cuando hay conductores 'pending'
 * ===================================================================== */
async function sendPendingDriversAlert(db, { driverId, driverName }) {
  // Anti-duplicado por driver (2h ventana)
  const driverRef = db.collection("driversTaxiGo").doc(driverId);
  const doc = await driverRef.get();
  const lastAt = doc.exists ? doc.data().pendingNotifiedAt : null;

  if (lastAt && lastAt.toMillis() > Date.now() - 2 * 60 * 60 * 1000) {
    console.log(`⏱️ Ya se notificó recientemente por ${driverId}, omitido.`);
    return;
  }

  // Recolecta tokens de admins (soporta roles array y role string)
  const admins = new Map(); // token dedup
  try {
    const q1 = await db
      .collection("driversTaxiGo")
      .where("roles", "array-contains-any", ["admin", "superadmin"])
      .limit(1000)
      .get();
    q1.forEach(d => {
      const v = d.data() || {};
      const t = v.fcmToken || v.token || v.fcm;
      if (t) admins.set(t, true);
    });
  } catch (e) {
    console.log("roles array query skipped/failed:", e.message);
  }
  try {
    const q2 = await db
      .collection("driversTaxiGo")
      .where("role", "in", ["admin", "superadmin"])
      .limit(1000)
      .get();
    q2.forEach(d => {
      const v = d.data() || {};
      const t = v.fcmToken || v.token || v.fcm;
      if (t) admins.set(t, true);
    });
  } catch (e) {
    console.log("role string query skipped/failed:", e.message);
  }

  const tokens = Array.from(admins.keys());
  if (tokens.length === 0) {
    console.log("🚫 No hay admins con token FCM.");
    return;
  }

  const title = "Conductores pendientes";
  const body =
    driverName && driverName.trim().length > 0
      ? `Nuevo registro en revisión: ${driverName}`
      : "Tienes conductores en estado pendiente por aprobar.";

  const payload = {
    notification: { title, body },
    data: {
      type: "pending_drivers",
      route: "/admin/drivers",   // ruta destino en Flutter
      filter: "pending",
      driverId: String(driverId || ""),
      click_action: "FLUTTER_NOTIFICATION_CLICK",
    },
    android: {
      priority: "high",
      notification: {
        channelId: "taxigo_admin", // canal que creaste en la app
        sound: "default",
      },
      collapseKey: "pending_drivers",   // colapsa duplicadas
      ttl: 60 * 60 * 1000,              // 1 hora
    },
    apns: {
      headers: { "apns-collapse-id": "pending_drivers" },
      payload: { aps: { sound: "default" } },
    },
  };

  const CHUNK = 300;
  let ok = 0, fail = 0;
  for (let i = 0; i < tokens.length; i += CHUNK) {
    const slice = tokens.slice(i, i + CHUNK);
    const resp = await admin.messaging().sendEachForMulticast({
      tokens: slice,
      ...payload,
    });
    ok += resp.successCount;
    fail += resp.failureCount;
    console.log(`Admins lote OK=${resp.successCount} FAIL=${resp.failureCount}`);
  }

  if (ok > 0) {
    await driverRef.set(
      { pendingNotifiedAt: admin.firestore.Timestamp.now() },
      { merge: true }
    );
  }
  console.log(`✅ Enviados=${ok}, Fallidos=${fail}`);
}

exports.notifyAdminsOnDriverCreatedPending = onDocumentCreated(
  "driversTaxiGo/{driverId}",
  async (event) => {
    const after = event.data?.data();
    if (!after) return;
    if (String(after.status || "").toLowerCase() !== "pending") return;
    const db = admin.firestore();
    await sendPendingDriversAlert(db, {
      driverId: event.params.driverId,
      driverName: after.firstName
        ? `${after.firstName} ${after.lastName || ""}`.trim()
        : (after.email || after.phone || ""),
    });
  }
);

exports.notifyAdminsOnDriverStatusPending = onDocumentUpdated(
  "driversTaxiGo/{driverId}",
  async (event) => {
    const before = event.data?.before.data();
    const after  = event.data?.after.data();
    if (!before || !after) return;

    const prev = String(before.status || "").toLowerCase();
    const next = String(after.status || "").toLowerCase();

    if (prev === "pending" || next !== "pending") return;

    const db = admin.firestore();
    await sendPendingDriversAlert(db, {
      driverId: event.params.driverId,
      driverName: after.firstName
        ? `${after.firstName} ${after.lastName || ""}`.trim()
        : (after.email || after.phone || ""),
    });
  }
);
