import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(here);
const paths = [
  "src/release.json",
  "Comfdex/manifest.json",
  "辅助工具（可删除）/package.json",
  "辅助工具（可删除）/package-lock.json",
];
const documents = await Promise.all(
  paths.map(async (name) =>
    JSON.parse(await readFile(path.join(root, name), "utf8")),
  ),
);
const argument = process.argv[2] ?? "--check";
const version =
  argument === "--check" ? documents[0].version : argument.replace(/^v/, "");
assert.match(version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
assert.ok(
  version.split(".").every((part) => Number.isSafeInteger(Number(part))),
);
if (argument === "--check") {
  for (let i = 0; i < documents.length; i++)
    assert.equal(documents[i].version, version, `${paths[i]} version differs`);
  assert.equal(
    documents[3].packages[""].version,
    version,
    "lockfile root version differs",
  );
} else {
  for (const document of documents) document.version = version;
  documents[3].packages[""].version = version;
  for (let i = 0; i < paths.length; i++)
    await writeFile(
      path.join(root, paths[i]),
      JSON.stringify(documents[i], null, 2) + "\n",
    );
}
if (process.argv[3])
  assert.equal(
    process.argv[3],
    `v${version}`,
    "release tag must match the built version",
  );
console.log(
  `Comfdex ${version}: manifest, UI/host metadata, development package and lockfile synchronized.`,
);
