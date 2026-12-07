import { createLocalBackup, restoreLocalBackup, verifyLocalBackup } from "./backup.ts";

const [command, ...args] = process.argv.slice(2);

try {
  if (command === "backup" && args.length === 3) {
    const result = await createLocalBackup({ databasePath: args[0]!, objectDirectory: args[1]!, destination: args[2]! });
    process.stdout.write(`${result.directory}\n`);
  } else if (command === "verify" && args.length === 1) {
    const result = await verifyLocalBackup({ directory: args[0]! });
    process.stdout.write(`verified ${result.directory} (${result.objectCount} checkpoint objects)\n`);
  } else if (command === "restore" && args.length === 2) {
    const result = await restoreLocalBackup({ directory: args[0]!, destination: args[1]! });
    process.stdout.write(`database: ${result.databasePath}\nobjects: ${result.objectDirectory}\n`);
  } else {
    process.stderr.write("Usage: node --experimental-strip-types src/backup/backup-cli.ts backup <database> <objects> <backup-dir>\n       node --experimental-strip-types src/backup/backup-cli.ts verify <backup-dir>\n       node --experimental-strip-types src/backup/backup-cli.ts restore <backup-dir> <new-destination-dir>\n");
    process.exitCode = 2;
  }
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
