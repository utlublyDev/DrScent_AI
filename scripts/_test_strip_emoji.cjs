// Proves the emoji stripper handles the strings this bot actually produces.
const { stripEmoji } = require('/Users/hossam/DrScent_AI/apps/api/dist/common/text.js');

const cases = [
  'هلا وسهلا فيك 🌸 كيف أقدر أساعدك اليوم؟',
  'ما لقيت طلب مسجّل على رقمك 🙏 لو عندك رقم الطلب ابعتلي إياه.',
  'Your email is verified ✅ I can look at your orders now.',
  'Great 👍🏽 choice — the Oudy spray is AED 19.95 ✨🔥',
  'وصلتني الصورة بس ما قدرت أقرأها 🙏 ممكن ترسل صورة أوضح؟',
];

for (const input of cases) {
  console.log('in :', input);
  console.log('out:', stripEmoji(input));
  console.log('---');
}
