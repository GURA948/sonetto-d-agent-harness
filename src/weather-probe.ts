import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { WeatherService } from './weather.js';

/** Explicit manual public GET, independent of DSH, model keys, listeners and application state. */
async function probe(): Promise<void> {
  const secrets = [process.env.MUSE_LLM_API_KEY || '', process.env.DEEPSEEK_API_KEY || ''];
  const logger = createLogger(secrets);
  try {
    const config = loadConfig({ ...process.env, MUSE_LLM_PROVIDER: 'mock', MUSE_WEATHER_PROVIDER: 'open-meteo' });
    const result = await new WeatherService(config.weather, undefined, secrets).today();
    logger.info('weather.probe', { status: result.status, source: result.source, date: result.date, message: result.message });
    if (result.status === 'missing') process.exitCode = 1;
  } catch {
    logger.error('weather.probe_failed');
    process.exitCode = 1;
  }
}

void probe();
