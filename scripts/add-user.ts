/**
 * Creates an additional (non-admin) user.
 *
 *   npm run add-user -- someone@example.com
 *
 * The password is read from a hidden prompt (or ADD_USER_PASSWORD for automation) and only its
 * bcrypt hash (cost 12) is stored. The administrator account (ADMIN_EMAIL) is never touched.
 * Reads MONGODB_URI / MONGODB_DB from .env.local (via @next/env).
 */
import { loadEnvConfig } from "@next/env";
import bcrypt from "bcryptjs";
import readline from "node:readline";
import { z } from "zod";

loadEnvConfig(process.cwd());

function promptHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const w = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WriteStream };
    let muted = false;
    w._writeToOutput = (s: string) => {
      if (!muted || s.includes(question)) w.output.write(s);
    };
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write("\n");
      resolve(answer);
    });
    muted = true;
  });
}

async function main() {
  const email = z.string().trim().toLowerCase().pipe(z.email().max(254)).safeParse(process.argv[2] ?? "");
  if (!email.success) {
    console.error("Usage: npm run add-user -- <email>");
    process.exit(1);
  }

  let password = process.env.ADD_USER_PASSWORD;
  if (!password) {
    password = await promptHidden("Password for the new user: ");
    if (password !== (await promptHidden("Repeat password: "))) {
      console.error("Passwords do not match.");
      process.exit(1);
    }
  }
  if (password.length < 12 || password.length > 256) {
    console.error("Use between 12 and 256 characters.");
    process.exit(1);
  }

  const adminEmail = process.env.ADMIN_EMAIL?.trim().toLowerCase();
  if (adminEmail && adminEmail === email.data) {
    console.error("That email belongs to the administrator (ADMIN_EMAIL). Pick another one.");
    process.exit(1);
  }

  const { getCollections } = await import("../src/lib/mongodb/collections");
  const { getMongoClient } = await import("../src/lib/mongodb/client");
  const { users } = await getCollections();

  if (await users.findOne({ email: email.data }, { projection: { _id: 1 } })) {
    console.error(`A user with email ${email.data} already exists. Nothing was changed.`);
    await (await getMongoClient()).close();
    process.exit(1);
  }

  const passwordHash = await bcrypt.hash(password, 12);
  const res = await users.insertOne({
    email: email.data,
    role: "user",
    passwordHash,
    createdAt: new Date(),
  } as never);
  console.log(`Created user ${email.data} (id ${res.insertedId.toString()}). They can sign in at /login.`);
  await (await getMongoClient()).close();
}

main().catch((err) => {
  console.error("Failed to add user:", err instanceof Error ? err.message : err);
  process.exit(1);
});
