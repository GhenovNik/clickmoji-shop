// Draws the test pictures of a shopping list. Everything in them is invented here: the text,
// the layout and the "paper"; only the letters are drawn with a font installed on the machine.
// The files are committed, so this runs only by hand: node tests/e2e/fixtures/pictures/make.mjs
// The noise of list-en.jpg is random: keep the committed file unless it is meant to change.
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const lines = {
  ru: ['Молоко 2 л', 'Хлеб белый 1 шт', 'Яблоки 1,5 кг', 'Помидоры 500 г', 'Сыр 300 г'],
  en: ['Milk 2 l', 'White bread 1 pc', 'Apples 1.5 kg', 'Tomatoes 500 g', 'Butter 250 g'],
  count: ['Eggs 10', 'Rice 1 kg', 'Tomatoes 500 g'],
  es: ['Leche 2 l', 'Pan blanco 1 ud', 'Manzanas 1,5 kg', 'Tomates 500 g', 'Queso 300 g'],
};
const text = (rows, { x, y, step, size, color }) =>
  rows
    .map(
      (row, index) =>
        `<text x="${x}" y="${y + index * step}" font-family="Arial, sans-serif" font-size="${size}" fill="${color}">${row}</text>`
    )
    .join('');
const svg = (width, height, body) =>
  Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${body}</svg>`
  );
const file = (name) => fileURLToPath(new URL(name, import.meta.url));

// A screenshot of notes, light theme.
await sharp(
  svg(
    750,
    760,
    `<rect width="750" height="760" fill="#ffffff"/><rect width="750" height="90" fill="#f2f2f7"/>
    ${text(lines.ru, { x: 48, y: 190, step: 110, size: 42, color: '#1c1c1e' })}`
  )
)
  .png({ palette: true })
  .toFile(file('list-ru.png'));

// A photo of a printed sheet: tilted by 1.5 degrees, uneven light, soft focus, sensor noise.
const noise = await sharp({
  create: {
    width: 1200,
    height: 1000,
    channels: 3,
    noise: { type: 'gaussian', mean: 128, sigma: 12 },
    background: '#808080',
  },
})
  .png()
  .toBuffer();
await sharp(
  svg(
    1200,
    1000,
    `<defs><linearGradient id="light" x2="1" y2="1"><stop stop-color="#fbf8ef"/><stop offset="1" stop-color="#cfc8b8"/></linearGradient></defs>
    <rect width="1200" height="1000" fill="#7d6a58"/>
    <g transform="rotate(-1.5 600 500)"><rect x="70" y="60" width="1060" height="880" fill="url(#light)"/>
    ${text(lines.en, { x: 170, y: 230, step: 140, size: 62, color: '#33312e' })}</g>`
  )
)
  .composite([{ input: noise, blend: 'soft-light' }])
  .blur(0.8)
  .jpeg({ quality: 82 })
  .toFile(file('list-en.jpg'));

// A screenshot of a chat message, dark theme.
await sharp(
  svg(
    750,
    760,
    `<rect width="750" height="760" fill="#111b21"/><rect x="30" y="70" width="640" height="620" rx="24" fill="#1f2c34"/>
    ${text(lines.es, { x: 70, y: 180, step: 110, size: 42, color: '#e9edef' })}`
  )
)
  .png({ palette: true })
  .toFile(file('list-es.png'));

// A screenshot with a bare count that ends in 0, which must not look misread.
await sharp(
  svg(
    750,
    540,
    `<rect width="750" height="540" fill="#ffffff"/><rect width="750" height="90" fill="#f2f2f7"/>
    ${text(lines.count, { x: 48, y: 190, step: 110, size: 42, color: '#1c1c1e' })}`
  )
)
  .png({ palette: true })
  .toFile(file('list-en-count.png'));
