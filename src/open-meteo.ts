import { canonicalClientTimeZone } from '@deepseek-ai/dsh-util-time';
import type { AppConfig } from './config.js';
import { isCalendarDate } from './calendar.js';
import { object } from './synthetic-file.js';
import { WeatherError, type WeatherForecast, type WeatherProvider, type WeatherRequest, type WeatherMissingReason } from './weather-provider.js';

const ENDPOINT = 'https://api.open-meteo.com/v1/forecast';
const MIN_INTERVAL_MS = 60_000;
const MAX_RESPONSE_BYTES = 65_536;

// WMO interpretation from https://open-meteo.com/en/docs, local Chinese descriptions.
const CONDITIONS: Readonly<Record<number, string>> = {
  0: '晴', 1: '大部晴朗', 2: '多云', 3: '阴', 45: '雾', 48: '雾凇',
  51: '小毛毛雨', 53: '中等毛毛雨', 55: '强毛毛雨', 56: '轻微冻毛毛雨', 57: '强冻毛毛雨',
  61: '小雨', 63: '中雨', 65: '大雨', 66: '轻微冻雨', 67: '强冻雨',
  71: '小雪', 73: '中雪', 75: '大雪', 77: '米雪', 80: '小阵雨', 81: '中等阵雨', 82: '强阵雨',
  85: '小阵雪', 86: '强阵雪', 95: '雷暴', 96: '雷暴伴小冰雹', 97: '强雷暴', 99: '雷暴伴大冰雹',
};

function retryDelay(value: string | null, at: number): number {
  if (!value) return MIN_INTERVAL_MS;
  const delay = /^\d+$/.test(value.trim()) ? Number(value) * 1000 : Date.parse(value) - at;
  return Number.isFinite(delay) ? Math.max(MIN_INTERVAL_MS, delay) : MIN_INTERVAL_MS;
}

/** Bound the decoded body as well as the headers wait. Cancellation never waits for the remote end. */
async function readJson(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || '')
    || Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) {
    void response.body?.cancel().catch(() => {});
    throw new WeatherError('invalid_forecast');
  }
  if (!response.body) throw new WeatherError('invalid_forecast');
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new WeatherError('invalid_forecast');
      chunks.push(value);
    }
    signal.throwIfAborted();
    try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))) as unknown; }
    catch { throw new WeatherError('invalid_forecast'); }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

function parseForecast(value: unknown, request: WeatherRequest, timeZone: string): WeatherForecast {
  try {
    const row = object(value);
    // The API may canonicalize aliases (e.g. UTC -> GMT). Compare IANA identities.
    if (row.error || typeof row.timezone !== 'string'
      || canonicalClientTimeZone(row.timezone === 'GMT' ? 'UTC' : row.timezone) !== canonicalClientTimeZone(timeZone)) throw new Error();
    if (typeof row.latitude !== 'number' || !Number.isFinite(row.latitude) || Math.abs(row.latitude) > 90
      || typeof row.longitude !== 'number' || !Number.isFinite(row.longitude) || Math.abs(row.longitude) > 180) throw new Error();
    const daily = object(row.daily), units = object(row.daily_units);
    if (units.time !== 'iso8601' || units.weather_code !== 'wmo code'
      || units.temperature_2m_min !== '°C' || units.temperature_2m_max !== '°C') throw new Error();
    // Each request is exactly one local calendar day; never silently take the first other day.
    const single = (key: string): unknown => {
      const values = daily[key];
      if (!Array.isArray(values) || values.length !== 1) throw new Error();
      return values[0];
    };
    if (single('time') !== request.date) throw new Error();
    const code = single('weather_code'), min = single('temperature_2m_min'), max = single('temperature_2m_max');
    if (typeof code !== 'number' || !Number.isInteger(code) || !Object.hasOwn(CONDITIONS, code)
      || typeof min !== 'number' || typeof max !== 'number' || !Number.isFinite(min) || !Number.isFinite(max)
      || min < -100 || max > 70 || min > max) throw new Error();
    return { date: request.date, location: request.location, synthetic: false,
      summary: CONDITIONS[code]!, temperatureMinC: min, temperatureMaxC: max };
  } catch { throw new WeatherError('invalid_forecast'); }
}

/** One fixed HTTPS read endpoint. Only public coordinates, day, units and timezone leave this process. */
export class OpenMeteoWeatherProvider implements WeatherProvider {
  readonly id = 'open_meteo';
  readonly attribution = Object.freeze({ text: 'Weather data by Open-Meteo.com', url: 'https://open-meteo.com/',
    license: 'CC BY 4.0', licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
    changes: '按日选取最低/最高气温，WMO 天气代码转为中文。' });
  private nextRequestAt = 0;
  private cooldownReason: WeatherMissingReason = 'rate_limited';
  private requestSerial = 0;

  constructor(private readonly config: Pick<AppConfig['weather'], 'latitude' | 'longitude' | 'timeZone'>,
    private readonly fetcher: typeof fetch = globalThis.fetch, private readonly now = Date.now) {}

  async forecast(request: WeatherRequest): Promise<WeatherForecast> {
    request.signal.throwIfAborted();
    if (!isCalendarDate(request.date)) throw new WeatherError('invalid_forecast');
    const at = this.now();
    if (at < this.nextRequestAt) throw new WeatherError(this.cooldownReason, this.nextRequestAt);
    // Also bounds repeated offline/invalid requests and calls for different dates. No automatic retries.
    this.nextRequestAt = at + MIN_INTERVAL_MS;
    this.cooldownReason = 'rate_limited';
    const serial = ++this.requestSerial;
    const onAbort = () => { if (serial === this.requestSerial) this.cooldownReason = 'timed_out'; };
    request.signal.addEventListener('abort', onAbort, { once: true });
    const url = new URL(ENDPOINT);
    url.search = new URLSearchParams({ latitude: String(this.config.latitude), longitude: String(this.config.longitude),
      timezone: this.config.timeZone, start_date: request.date, end_date: request.date,
      daily: 'weather_code,temperature_2m_min,temperature_2m_max', temperature_unit: 'celsius', timeformat: 'iso8601' }).toString();
    try {
      const response = await this.fetcher(url, { method: 'GET', signal: request.signal,
        headers: { Accept: 'application/json' }, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' });
      if (request.signal.aborted) {
        void response.body?.cancel().catch(() => {});
        throw new WeatherError('timed_out');
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        const reason = response.status === 429 ? 'rate_limited' : 'http_error';
        if (response.status === 429 || response.status === 503) {
          this.nextRequestAt = Math.max(this.nextRequestAt, this.now() + retryDelay(response.headers.get('retry-after'), this.now()));
        }
        throw new WeatherError(reason, this.nextRequestAt);
      }
      return parseForecast(await readJson(response, request.signal), request, this.config.timeZone);
    } catch (error) {
      const reason = request.signal.aborted ? 'timed_out' : error instanceof WeatherError ? error.reason : 'provider_unavailable';
      if (serial === this.requestSerial) this.cooldownReason = reason;
      throw new WeatherError(reason, this.nextRequestAt);
    } finally { request.signal.removeEventListener('abort', onAbort); }
  }
}
