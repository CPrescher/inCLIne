import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const vaultPath = process.argv[2] || process.env.OBSIDIAN_VAULT_PATH;

if (!vaultPath) {
  console.error(
    "Usage: npm run deploy -- /path/to/your/obsidian-vault\nOr set OBSIDIAN_VAULT_PATH in your environment."
  );
  process.exit(1);
}

const resolvedVault = path.resolve(vaultPath);
if (!fs.existsSync(resolvedVault)) {
  console.error(`Vault directory does not exist: ${resolvedVault}`);
  process.exit(1);
}

const manifestPath = path.resolve("manifest.json");
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
const pluginDir = path.join(resolvedVault, ".obsidian", "plugins", manifest.id);

fs.mkdirSync(pluginDir, { recursive: true });

const filesToCopy = ["main.js", "manifest.json", "styles.css"];
for (const file of filesToCopy) {
  const src = path.resolve(file);
  if (!fs.existsSync(src)) {
    console.error(`Missing build artifact: ${file}. Run "npm run build" first.`);
    process.exit(1);
  }
  const dest = path.join(pluginDir, file);
  fs.copyFileSync(src, dest);
  console.log(`Copied ${file} -> ${dest}`);
}

console.log(`\nDeployed ${manifest.name} (${manifest.version}) to ${pluginDir}`);
console.log("Reload plugins or restart Obsidian, then enable 'inCLIne' in Community Plugins.");
