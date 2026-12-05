import type { AppConfig } from './config.js';
import { isCalendarDate, localCalendar } from './calendar.js';
import { textRedactor } from './logger.js';
import { object, onlyKeys, readSourceJson, sourceText, SourceError } from './synthetic-file.js';
import { OpenMeteoWeatherProvider } from './open-meteo.js';
import { WeatherError, type WeatherAttribution, type WeatherForecast, type WeatherMissingReason, type WeatherProvider, type WeatherRequest } from './weather-provider.js';
export type { WeatherAttribution, WeatherForecast, WeatherProvider, WeatherRequest } from './weather-provider.js';
export { OpenMeteoWeatherProvider } from './open-meteo.js';

export type WeatherResult = ({ status: 'available'; source: string; retrievedAt: number; message: string; attribution?: WeatherAttribution } & WeatherForecast)
  | { status: 'missing'; date: string; location: string; source: string; reason: WeatherMissingReason; message: string; retryAt?: number };

function temperatures(row: Record<string, unknown>): { temperatureMinC: number; temperatureMaxC: number } {
  const min = row.temperatureMinC, max = row.temperatureMaxC;
  if (typeof min !== 'number' || typeof max !== 'number' || !Number.isFinite(min) || !Number.isFinite(max)
    || min < -100 || max > 70 || min > max) throw new WeatherError('invalid_forecast');
  return { temperatureMinC: min, temperatureMaxC: max };
}

export class FixtureWeatherProvider implements WeatherProvider {
  readonly id = 'synthetic_fixture';
  constructor(private readonly path: string) {}
  async forecast(request: WeatherRequest): Promise<WeatherForecast> {
    try {
      request.signal.throwIfAborted();
      const row = object(await readSourceJson(this.path));
      onlyKeys(row, ['schemaVersion', 'synthetic', 'location', 'daily']);
      if (row.schemaVersion !== 1 || row.synthetic !== true) throw new WeatherError('invalid_fixture');
      const location = sourceText(row.location);
      if (location !== request.location) throw new WeatherError('location_mismatch');
      const daily = object(row.daily);
      onlyKeys(daily, ['summary', 'temperatureMinC', 'temperatureMaxC']);
      return { date: request.date, location, synthetic: true, summary: sourceText(daily.summary), ...temperatures(daily) };
    } catch (error) {
      if (error instanceof WeatherError) throw error;
      throw new WeatherError(error instanceof SourceError && error.reason === 'file_unavailable' ? 'file_unavailable' : 'invalid_fixture');
    }
  }
}

export class UnavailableWeatherProvider implements WeatherProvider {
  readonly id = 'unavailable';
  async forecast(): Promise<undefined> { return undefined; }
}

export function createWeatherProvider(config: AppConfig['weather']): WeatherProvider {
  if (config.provider === 'fixture') return new FixtureWeatherProvider(config.fixtureFile);
  if (config.provider === 'open-meteo') return new OpenMeteoWeatherProvider(config);
  return new UnavailableWeatherProvider();
}

const MISSING: Record<WeatherMissingReason, string> = {
  provider_unavailable: '天气来源尚未接入或暂时不可用', file_unavailable: '无法读取合成天气文件',
  invalid_fixture: '合成天气文件格式不正确或未标注 synthetic: true', invalid_forecast: '天气来源返回的数据不完整或日期不符',
  location_mismatch: '天气来源地点与配置城市不符', timed_out: '天气来源查询超时',
  http_error: '公共天气服务暂时无法响应', rate_limited: '天气来源查询过于频繁，请稍后再查',
};

export class WeatherService {
  private readonly redact: (value: string) => string;
  private readonly pending = new Map<string, Promise<WeatherResult>>();
  private readonly cache = new Map<string, { until: number; value: WeatherResult }>();
  constructor(private readonly config: AppConfig['weather'], private readonly provider = createWeatherProvider(config), secrets: readonly string[] = [], private readonly now = Date.now) {
    this.redact = textRedactor(secrets);
  }

  async forDate(date: string): Promise<WeatherResult> {
    if (!isCalendarDate(date)) throw new Error('invalid_calendar_date');
    // Public reads share one in-flight request and retain only two days for ten minutes.
    // The original retrievedAt survives a cache hit. Failed/expired reads never use stale data.
    if (this.provider.id !== 'open_meteo') return this.read(date);
    const cached = this.cache.get(date);
    if (cached && this.now() < cached.until) return structuredClone(cached.value);
    this.cache.delete(date);
    const pending = this.pending.get(date);
    if (pending) return structuredClone(await pending);
    const task = this.read(date);
    this.pending.set(date, task);
    try {
      const result = await task;
      if (result.status === 'available') {
        this.cache.set(date, { until: result.retrievedAt + 600_000, value: structuredClone(result) });
        while (this.cache.size > 2) this.cache.delete(this.cache.keys().next().value!);
      }
      return result;
    } finally { this.pending.delete(date); }
  }

  async today(): Promise<WeatherResult> {
    return this.forDate(localCalendar(this.now(), this.config.timeZone).date);
  }

  private attribution(): WeatherAttribution | undefined {
    if (!this.provider.attribution) return undefined;
    const row = object(this.provider.attribution);
    const https = (value: unknown): string => {
      const url = new URL(sourceText(value, 200));
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new WeatherError('invalid_forecast');
      return this.redact(url.href);
    };
    return { text: this.redact(sourceText(row.text)), url: https(row.url), license: this.redact(sourceText(row.license)),
      licenseUrl: https(row.licenseUrl), changes: this.redact(sourceText(row.changes)) };
  }

  private async read(date: string): Promise<WeatherResult> {
    const abort = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const source = this.redact(this.provider.id);
    const location = this.redact(this.config.location);
    try {
      const result = await Promise.race([
        Promise.resolve().then(() => this.provider.forecast({ date, location: this.config.location, signal: abort.signal })),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => { reject(new WeatherError('timed_out')); abort.abort(); }, this.config.timeoutMs);
        }),
      ]);
      if (!result) throw new WeatherError('provider_unavailable');
      const row = object(result);
      if (row.date !== date || typeof row.synthetic !== 'boolean') throw new WeatherError('invalid_forecast');
      if (row.location !== this.config.location) throw new WeatherError('location_mismatch');
      const forecast: WeatherForecast = { date, location, synthetic: row.synthetic,
        summary: this.redact(sourceText(row.summary)), ...temperatures(row) };
      const attribution = this.attribution();
      const credit = attribution ? ` ${attribution.text}（${attribution.url}），${attribution.license}（${attribution.licenseUrl}）；${attribution.changes}` : '';
      return { ...forecast, status: 'available', source, retrievedAt: this.now(), ...(attribution ? { attribution } : {}),
        message: `${location}：${forecast.summary}，${forecast.temperatureMinC}–${forecast.temperatureMaxC}°C${forecast.synthetic ? '（合成测试数据，并非实际天气）' : ''}。${credit}` };
    } catch (error) {
      const reason = abort.signal.aborted ? 'timed_out' : error instanceof WeatherError ? error.reason : error instanceof SourceError ? 'invalid_forecast' : 'provider_unavailable';
      const retryAt = error instanceof WeatherError ? error.retryAt : undefined;
      return { status: 'missing', date, location, source, reason, message: `天气缺项：${MISSING[reason]}。`,
        ...(retryAt !== undefined && Number.isFinite(retryAt) ? { retryAt } : {}) };
    } finally { clearTimeout(timer); }
  }
}
