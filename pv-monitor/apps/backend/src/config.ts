import { z } from "zod";

const Env = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().default(4000),
  HOST: z.string().default("0.0.0.0"),
  DATABASE_URL: z.string().default("postgres://postgres@localhost:5433/pv"),
  MQTT_URL: z.string().default("mqtt://localhost:1883"),
  MQTT_USERNAME: z.string().optional(),
  MQTT_PASSWORD: z.string().optional(),
  ML_URL: z.string().default("http://localhost:8000"),
  ML_TIMEOUT_MS: z.coerce.number().default(800),
  JWT_SECRET: z.string().min(16).default("dev-only-secret-change-me-please"),
  JWT_ACCESS_TTL: z.string().default("15m"),
  JWT_REFRESH_TTL: z.string().default("7d"),
  ADMIN_EMAIL: z.string().default("admin@pv.local"),
  ADMIN_PASSWORD: z.string().min(8).default("admin1234"),
  VIEWER_EMAIL: z.string().default("viewer@pv.local"),
  VIEWER_PASSWORD: z.string().min(8).default("viewer1234"),
  CORS_ORIGIN: z.string().default("http://localhost:5173"),
  DATA_DIR: z.string().default("./data"),
  LOG_LEVEL: z.string().default("info"),
  NOTIFY_WEBHOOK_URL: z.string().optional(),
  REPORT_CRON: z.string().default("55 23 * * *"),
  RETENTION_CRON: z.string().default("15 3 * * *"),
});

export type Config = z.infer<typeof Env>;
export const loadConfig = (env: NodeJS.ProcessEnv = process.env): Config => Env.parse(env);
