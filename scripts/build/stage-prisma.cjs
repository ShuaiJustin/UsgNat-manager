const fs = require('node:fs/promises');
const path = require('node:path');

// Prisma embeds the generator's absolute output and schema paths in both entry points.
// Stage portable copies before ASAR hashing, leaving the development client untouched.
exports.default = async function stagePrisma({ packager }) {
  const { appDir } = packager.info;
  const dest = path.join(appDir, 'dist', 'prisma-client');
  await fs.mkdir(dest, { recursive: true });
  for (const file of ['index.js', 'edge.js']) {
    const source = path.join(appDir, 'node_modules', '.prisma', 'client', file);
    let content = await fs.readFile(source, 'utf8');
    for (const relative of ['node_modules/@prisma/client', 'prisma/schema.prisma']) {
      const absolute = JSON.stringify(path.join(appDir, relative));
      if (!content.includes(absolute)) throw new Error(`Unexpected Prisma path in ${file}: ${relative}`);
      content = content.replaceAll(absolute, JSON.stringify(relative));
    }
    await fs.writeFile(path.join(dest, file), content);
  }
};
