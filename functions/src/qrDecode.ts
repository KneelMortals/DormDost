import { PNG } from 'pngjs';
import jsQR from 'jsqr';

/**
 * Decodes the UPI payment URI embedded in a QR image returned by Razorpay's
 * QR Codes API.
 *
 * Razorpay's QR image is a poster containing the UPI QR (and optionally
 * branding/description), so the image is scanned with jsQR to recover the
 * `upi://pay?...` string. The app renders that string directly so a phone's
 * UPI app opens the pay screen when the code is scanned, instead of a
 * Razorpay web page.
 */
export function decodeUpiQrFromPng(bytes: Buffer): string | null {
  if (!bytes || bytes.length === 0) return null;
  let png: PNG;
  try {
    png = PNG.sync.read(bytes);
  } catch (_) {
    return null;
  }
  const pixels = new Uint8ClampedArray(
    png.data.buffer,
    png.data.byteOffset,
    png.data.byteLength,
  );
  let data = '';
  try {
    data = String(jsQR(pixels, png.width, png.height)?.data || '').trim();
  } catch (_) {
    return null;
  }
  return isDirectUpiUri(data) ? data : null;
}

/** Whether a string is a direct UPI payment intent (`upi://pay?...`). */
export function isDirectUpiUri(value: string): boolean {
  return /^upi:\/\/pay\?/i.test(String(value || '').trim());
}

/**
 * Checks that a `upi://pay` URI carries a payee address and the exact amount
 * (in paise) so a stale or wrong QR can never be shown to the payer.
 */
export function upiUriMatchesAmount(uri: string, amountPaise: number): boolean {
  if (!isDirectUpiUri(uri)) return false;
  try {
    const parsed = new URL(uri);
    const pa = String(parsed.searchParams.get('pa') || '').trim();
    if (!pa) return false;
    const am = String(parsed.searchParams.get('am') || '').trim();
    if (!am) return false;
    const rupees = Number(am);
    if (!Number.isFinite(rupees) || rupees <= 0) return false;
    return Math.round(rupees * 100) === Math.round(amountPaise);
  } catch (_) {
    return false;
  }
}

/**
 * Downloads the Razorpay-hosted QR poster and decodes its UPI URI. Returns
 * null on any network/format problem so the caller can fall back safely.
 */
export async function fetchAndDecodeUpiQr(
  imageUrl: string,
): Promise<string | null> {
  const url = String(imageUrl || '').trim();
  if (!/^https?:\/\//i.test(url)) return null;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'image/png,image/*;q=0.9,*/*;q=0.1' },
      redirect: 'follow',
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length === 0 || bytes.length > 8 * 1024 * 1024) return null;
    return decodeUpiQrFromPng(bytes);
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}
