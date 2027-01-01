import fs from 'fs';
import Jimp from 'jimp';

// === 1. KONFIGURASI LOKASI & THRESHOLD ===
const SUKOLILO = { lat: -7.289, lon: 112.796 };
const ZOOM = 12;
const RADIUS_PX = 8;        // Area sampel 17x17 piksel di sekitar Sukolilo (~2 km)
const MIN_PIXELS = 5;       // Minimal 5 piksel berwarna agar tidak false alarm
const COOLDOWN_MENIT = 30;  // Jeda minimal antar notifikasi jika level tidak naik

const HEADERS_BMKG = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Referer': 'https://stamet-juanda.bmkg.go.id/radar/',
  'X-Requested-With': 'XMLHttpRequest',
  'Accept': '*/*'
};

// === 2. KONVERSI LAT/LON KE TILE & PIKSEL (WEB MERCATOR) ===
function latLonToTilePixel(lat, lon, zoom) {
  const n = Math.pow(2, zoom);
  const xFloat = ((lon + 180) / 360) * n;
  const latRad = (lat * Math.PI) / 180;
  const yFloat = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;

  const tileX = Math.floor(xFloat);
  const tileY = Math.floor(yFloat);
  const pixelX = Math.floor((xFloat - tileX) * 256);
  const pixelY = Math.floor((yFloat - tileY) * 256);

  return { tileX, tileY, pixelX, pixelY };
}

// === 3. KLASIFIKASI WARNA RADAR NEXRAD (RGB -> HSV) ===
function rgbToHsv(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  const s = max === 0 ? 0 : d / max;
  const v = max;
  if (d !== 0) {
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
    else if (max === g) h = ((b - r) / d + 2) * 60;
    else h = ((r - g) / d + 4) * 60;
  }
  return { h, s, v };
}

function deteksiLevelWarna(r, g, b, a) {
  if (a < 100) return 0; // Transparan = cerah/tidak ada awan
  const { h, s, v } = rgbToHsv(r, g, b);
  if (s < 0.35 || v < 0.35) return 0;

  if (h >= 270 && h <= 335) return 4; // Ungu / Magenta (Ekstrem)
  if (h <= 15 || h >= 340) return 3;  // Merah (Sangat Lebat)
  if (h > 15 && h <= 42) return 2;    // Oranye (Lebat)
  if (h > 42 && h <= 68) return 1;    // Kuning (Sedang)
  return 0;                           // Biru / Hijau = Aman
}

const LABEL_LEVEL = {
  0: 'AMAN',
  1: 'KUNING (Hujan Sedang)',
  2: 'ORANYE (Hujan Lebat)',
  3: 'MERAH (Hujan Sangat Lebat)',
  4: 'UNGU (Hujan Ekstrem / Potensi Badai)'
};

// === 4. AMBIL TOKEN & GAMBAR RADAR BMKG ===
async function ambilTileRadar(tileX, tileY) {
  // Langkah 1: Minta token terbaru
  const tokenRes = await fetch('https://stamet-juanda.bmkg.go.id/radar/wmts-token.php', {
    headers: HEADERS_BMKG
  });
  if (!tokenRes.ok) {
    throw new Error(`Gagal ambil token BMKG (HTTP ${tokenRes.status}). Kemungkinan terblokir Cloudflare.`);
  }
  const tokenData = await tokenRes.json();
  console.log('Respon wmts-token.php:', tokenData);

  const token = tokenData.token;
  const exp = tokenData.exp;
  if (!token || !exp) {
    throw new Error(`Format token tidak dikenali: ${JSON.stringify(tokenData)}`);
  }

  // Langkah 2: Ambil gambar tile radar Sukolilo
  const v = Math.floor(Date.now() / 1000);
  const tileUrl = `https://stamet-juanda.bmkg.go.id/wmts/tiles/cmax_png_isoband/${ZOOM}/${tileX}/${tileY}.png?_v=${v}&palette=nexrad&token=${token}&exp=${exp}`;

  const imgRes = await fetch(tileUrl, { headers: HEADERS_BMKG });
  if (!imgRes.ok) {
    throw new Error(`Gagal unduh tile radar (HTTP ${imgRes.status})`);
  }

  const arrayBuffer = await imgRes.arrayBuffer();
  return await Jimp.read(Buffer.from(arrayBuffer));
}

// === 5. KIRIM WA VIA WAAJO ===
async function kirimWaajo(pesan) {
  const url = process.env.WAAJO_URL;
  const apiKey = process.env.WAAJO_API_KEY;
  const target = process.env.WAAJO_TARGET;

  if (!url || !apiKey || !target) {
    console.log('Secret Waajo belum diisi, melewati pengiriman WA.');
    return false;
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`
    },
    body: JSON.stringify({ target, message: pesan })
  });

  console.log('Status Waajo:', res.status, await res.text());
  return res.ok;
}

// === 6. PROSES UTAMA ===
async function main() {
  const status = JSON.parse(fs.readFileSync('./status.json', 'utf8'));
  const now = new Date();
  const waktuWIB = now.toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });

  const { tileX, tileY, pixelX, pixelY } = latLonToTilePixel(SUKOLILO.lat, SUKOLILO.lon, ZOOM);
  console.log(`[${waktuWIB}] Cek Tile ${ZOOM}/${tileX}/${tileY} di piksel (${pixelX}, ${pixelY})`);

  const image = await ambilTileRadar(tileX, tileY);
  const hitungLevel = { 1: 0, 2: 0, 3: 0, 4: 0 };

  for (let dx = -RADIUS_PX; dx <= RADIUS_PX; dx++) {
    for (let dy = -RADIUS_PX; dy <= RADIUS_PX; dy++) {
      const px = Math.min(Math.max(pixelX + dx, 0), 255);
      const py = Math.min(Math.max(pixelY + dy, 0), 255);
      const rgba = Jimp.intToRGBA(image.getPixelColor(px, py));
      const lvl = deteksiLevelWarna(rgba.r, rgba.g, rgba.b, rgba.a);
      if (lvl > 0) hitungLevel[lvl]++;
    }
  }

  let levelTertinggi = 0;
  for (let lvl = 4; lvl >= 1; lvl--) {
    if (hitungLevel[lvl] >= MIN_PIXELS) {
      levelTertinggi = lvl;
      break;
    }
  }

  console.log('Deteksi piksel:', hitungLevel, '-> Status:', LABEL_LEVEL[levelTertinggi]);

  const lastAlert = status.lastAlertTime ? new Date(status.lastAlertTime) : null;
  const selisihMenit = lastAlert ? (now - lastAlert) / 60000 : 999;

  const harusKirim =
    levelTertinggi > 0 &&
    (selisihMenit >= COOLDOWN_MENIT || levelTertinggi > (status.lastLevel || 0));

  if (harusKirim) {
    const pesan =
      `⚠️ *PACUL - PANTAU CUACA SUKOLILO*\n\n` +
      `Terdeteksi awan hujan di sekitar Kecamatan Sukolilo:\n` +
      `• *Status:* ${LABEL_LEVEL[levelTertinggi]}\n` +
      `• *Waktu:* ${waktuWIB} WIB\n` +
      `• *Sumber:* Radar BMKG Juanda\n\n` +
      `Mohon kewaspadaan dan antisipasi di wilayah masing-masing. 🙏`;

    const terkirim = await kirimWaajo(pesan);
    if (terkirim) {
      status.lastAlertTime = now.toISOString();
    }
  }

  status.lastChecked = now.toISOString();
  status.lastLevel = levelTertinggi;
  status.lastStatus = LABEL_LEVEL[levelTertinggi];
  fs.writeFileSync('./status.json', JSON.stringify(status, null, 2));
}

main().catch(err => {
  console.error('Error PACUL:', err);
  process.exit(1);
});
