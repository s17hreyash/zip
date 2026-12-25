import readline from 'node:readline';
import { z } from 'zod';
import { hashPassword } from '../shared/crypto.js';
import { createPrismaClient } from '../shared/db.js';
import { loadDotEnvIfPresent, parseEnv } from '../shared/env.js';
import { writeAuditLog } from '../modules/audit/audit.service.js';

const setupInputSchema = z.object({
  cafeName: z.string().trim().min(2).max(120),
  cafeSlug: z
    .string()
    .trim()
    .min(2)
    .max(60)
    .regex(/^[a-z0-9-]+$/, 'slug must be lowercase alphanumeric and hyphens only'),
  invoiceCafeCode: z
    .string()
    .trim()
    .regex(/^[A-Z0-9]{2}$/, 'invoiceCafeCode must be exactly 2 uppercase alphanumeric characters'),
  ownerName: z.string().trim().min(2).max(120),
  ownerEmail: z.string().trim().toLowerCase().email(),
  ownerPassword: z.string().min(10, 'Owner password must be at least 10 characters').max(200),
  timezone: z.string().trim().min(1).default('Asia/Kolkata'),
});

function readArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

function promptHidden(question: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: true,
    });
    const mutableRl = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WriteStream };
    mutableRl.output.write(question);
    const originalWrite = mutableRl._writeToOutput.bind(rl);
    mutableRl._writeToOutput = (s: string) => {
      if (s.includes('\n') || s.includes('\r')) {
        originalWrite('\n');
      }
    };
    rl.question('', (answer) => {
      rl.close();
      resolve(answer);
    });
    rl.on('SIGINT', () => {
      rl.close();
      reject(new Error('Aborted by user.'));
    });
  });
}

async function main(): Promise<void> {
  loadDotEnvIfPresent();
  const env = parseEnv(process.env);

  const cafeName = readArg('--name');
  const cafeSlug = readArg('--slug');
  const invoiceCafeCode = readArg('--cafe-code');
  const ownerName = readArg('--owner-name');
  const ownerEmail = readArg('--owner-email');
  const timezone = readArg('--timezone') ?? 'Asia/Kolkata';

  // Never accept passwords on CLI argv (shell history leak!) and never use a default password.
  if (process.argv.some((a) => a.startsWith('--password') || a.startsWith('--owner-password'))) {
    throw new Error('Do not pass passwords as CLI arguments. Enter it interactively or via SETUP_OWNER_PASSWORD.');
  }

  const ownerPassword =
    process.env.SETUP_OWNER_PASSWORD ?? (await promptHidden('Enter initial Owner password (min 10 chars): '));

  const parsed = setupInputSchema.safeParse({
    cafeName,
    cafeSlug,
    invoiceCafeCode,
    ownerName,
    ownerEmail,
    ownerPassword,
    timezone,
  });

  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid setup input: ${issues}`);
  }

  const data = parsed.data;
  const passwordHash = await hashPassword(data.ownerPassword);
  const prisma = createPrismaClient(env.DATABASE_URL);

  try {
    const existingUser = await prisma.user.findUnique({ where: { email: data.ownerEmail } });
    if (existingUser) {
      throw new Error('An account with that owner email already exists. Aborting without changes.');
    }

    const result = await prisma.$transaction(async (tx) => {
      const cafe = await tx.cafe.create({
        data: {
          name: data.cafeName,
          slug: data.cafeSlug,
          invoiceCafeCode: data.invoiceCafeCode,
          timezone: data.timezone,
        },
      });

      await tx.cafeSettings.create({
        data: { cafeId: cafe.id },
      });

      await tx.device.create({
        data: {
          cafeId: cafe.id,
          deviceCode: 'WB',
          label: 'Online Web Orders (Virtual)',
          deviceType: 'SHARED_POS_KITCHEN',
          osPlatform: 'web',
          isVirtualOnline: true,
        },
      });

      const owner = await tx.user.create({
        data: {
          email: data.ownerEmail,
          fullName: data.ownerName,
          passwordHash,
        },
      });

      await tx.cafeMembership.create({
        data: {
          cafeId: cafe.id,
          userId: owner.id,
          role: 'OWNER',
        },
      });

      await writeAuditLog(tx, {
        cafeId: cafe.id,
        actorUserId: owner.id,
        actorRole: 'OWNER',
        action: 'cafe.setup_initialized',
        entityType: 'cafe',
        entityId: cafe.id,
        metadata: { cafeSlug: cafe.slug, invoiceCafeCode: cafe.invoiceCafeCode },
      });

      return { cafeId: cafe.id, cafeSlug: cafe.slug, ownerId: owner.id };
    });

    process.stdout.write(
      `Cafe initialized successfully.\n` +
        `  cafeId:   ${result.cafeId}\n` +
        `  cafeSlug: ${result.cafeSlug}\n` +
        `  ownerId:  ${result.ownerId}\n`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
