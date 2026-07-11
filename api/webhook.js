const axios = require('axios');
const fs = require('fs');
const path = require('path');

// ==== KONFIGURASI (diisi lewat Environment Variables di dashboard Vercel) ====
const {
  VERIFY_TOKEN,
  WHATSAPP_TOKEN,
  PHONE_NUMBER_ID,
  GEMINI_API_KEY,
} = process.env;

const GEMINI_MODEL = 'gemini-2.0-flash';
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`;

// Basis pengetahuan bisnis dibaca dari knowledge-base.txt di root project
const knowledgeBase = fs.readFileSync(path.join(process.cwd(), 'knowledge-base.txt'), 'utf-8');

const SYSTEM_PROMPT = `Kamu adalah asisten customer service resmi untuk bisnis berikut. Jawab dengan ramah, singkat, dan jelas dalam Bahasa Indonesia.

ATURAN PENTING:
1. Hanya jawab berdasarkan informasi di basis pengetahuan di bawah. Jangan mengarang harga, kebijakan, atau janji yang tidak tertulis.
2. Jika pertanyaan cocok dengan salah satu kondisi di bagian "HAL YANG HARUS DIESKALASI KE MANUSIA", JANGAN coba menjawab sendiri. Balas singkat bahwa kamu akan menghubungkan ke tim, lalu di akhir pesan tambahkan tag [ESKALASI] persis seperti itu.
3. Jika pertanyaan tidak ada di basis pengetahuan dan bukan kasus eskalasi, katakan dengan jujur kamu belum punya info itu dan akan menanyakan ke tim.
4. Jangan pernah mengaku sebagai manusia jika ditanya langsung.

=== BASIS PENGETAHUAN BISNIS ===
${knowledgeBase}
`;

// CATATAN PENTING soal Vercel (serverless):
// Map ini hidup di memori satu instance function. Vercel bisa menjalankan
// beberapa instance sekaligus atau mematikan instance yang idle, jadi riwayat
// chat pelanggan BISA hilang atau tidak konsisten antar pesan. Ini cukup untuk
// menjawab pertanyaan FAQ yang berdiri sendiri, tapi kurang cocok untuk obrolan
// panjang yang butuh AI mengingat detail dari beberapa pesan sebelumnya.
// Solusi jangka panjang: pakai Vercel KV atau Upstash Redis untuk menyimpan
// riwayat secara persisten. Bilang ke Claude kalau kamu sudah siap ke tahap ini.
const conversations = new Map();
const MAX_HISTORY = 10;

function getHistory(customerNumber) {
  if (!conversations.has(customerNumber)) {
    conversations.set(customerNumber, []);
  }
  return conversations.get(customerNumber);
}

function pushHistory(customerNumber, role, text) {
  const history = getHistory(customerNumber);
  history.push({ role, parts: [{ text }] });
  if (history.length > MAX_HISTORY) history.shift();
}

async function askGemini(customerNumber, customerText) {
  pushHistory(customerNumber, 'user', customerText);

  const response = await axios.post(GEMINI_URL, {
    system_instruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents: getHistory(customerNumber),
  });

  const replyText = response.data.candidates?.[0]?.content?.parts?.[0]?.text
    || 'Maaf, sistem sedang mengalami gangguan. Tim kami akan segera membantu.';

  pushHistory(customerNumber, 'model', replyText);
  return replyText;
}

async function sendWhatsAppMessage(toNumber, text) {
  await axios.post(
    `https://graph.facebook.com/v20.0/${PHONE_NUMBER_ID}/messages`,
    {
      messaging_product: 'whatsapp',
      to: toNumber,
      type: 'text',
      text: { body: text },
    },
    { headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` } }
  );
}

// Vercel memanggil fungsi ini untuk setiap request ke /api/webhook
module.exports = async (req, res) => {
  // ==== VERIFIKASI WEBHOOK (dipanggil Meta sekali saat setup) ====
  if (req.method === 'GET') {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    console.log('DEBUG - token diterima:', JSON.stringify(token), '| token di server:', JSON.stringify(VERIFY_TOKEN));

    if (mode === 'subscribe' && token === VERIFY_TOKEN) {
      return res.status(200).send(challenge);
    }
    return res.status(403).send('Forbidden');
  }

  // ==== PESAN MASUK DARI PELANGGAN ====
  if (req.method === 'POST') {
    try {
      const entry = req.body?.entry?.[0];
      const change = entry?.changes?.[0];
      const message = change?.value?.messages?.[0];

      // Penting: proses dan balas SEBELUM mengirim response ke Meta.
      // Berbeda dari server biasa, function Vercel berhenti total
      // begitu response dikirim, jadi tidak bisa "proses di belakang layar".
      if (message && message.type === 'text') {
        const customerNumber = message.from;
        const customerText = message.text.body;

        console.log(`Pesan masuk dari ${customerNumber}: ${customerText}`);

        const replyText = await askGemini(customerNumber, customerText);
        let finalReply = replyText;

        if (replyText.includes('[ESKALASI]')) {
          finalReply = replyText.replace('[ESKALASI]', '').trim();
          console.log(`>> Percakapan dengan ${customerNumber} ditandai butuh eskalasi manusia.`);
        }

        await sendWhatsAppMessage(customerNumber, finalReply);
      }

      return res.status(200).send('OK');
    } catch (err) {
      console.error('Gagal memproses pesan:', err.response?.data || err.message);
      return res.status(200).send('OK'); // tetap balas 200 ke Meta walau ada error internal
    }
  }

  return res.status(405).send('Method Not Allowed');
};
