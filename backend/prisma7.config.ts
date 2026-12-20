import 'dotenv/config';
import { defineConfig } from 'prisma/config';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
    // `prisma db seed`: sample accounts (prisma/seed.ts).
    seed: 'ts-node -T prisma/seed.ts',
  },
  datasource: {
    url: process.env['DATABASE_URL'],
  },
});
