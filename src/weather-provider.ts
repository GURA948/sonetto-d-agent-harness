export interface WeatherRequest { date: string; location: string; signal: AbortSignal }
export interface WeatherForecast {
  date: string; location: string; synthetic: boolean; summary: string; temperatureMinC: number; temperatureMaxC: number;
}
export interface WeatherAttribution {
  text: string; url: string; license: string; licenseUrl: string; changes: string;
}
/** A provider performs only weather reads. Model selection, accounts and sending are outside this seam. */
export interface WeatherProvider {
  readonly id: string;
  readonly attribution?: WeatherAttribution;
  forecast(request: WeatherRequest): Promise<WeatherForecast | undefined>;
}
export type WeatherMissingReason = 'provider_unavailable' | 'file_unavailable' | 'invalid_fixture' | 'invalid_forecast'
  | 'location_mismatch' | 'timed_out' | 'http_error' | 'rate_limited';

/** Only these local codes may cross the provider boundary, never upstream error text. */
export class WeatherError extends Error {
  constructor(readonly reason: WeatherMissingReason, readonly retryAt?: number) { super(reason); }
}
