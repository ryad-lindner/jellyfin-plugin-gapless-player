import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { build } from 'esbuild';

const BUILD_ID_PLACEHOLDER = '__GAPLESS_BUILD_ID__';

// Bundle the client into a single classic script (IIFE) that registers
// window.GaplessPlayer. It is written into the C# project so it can be embedded
// as a resource and dropped next to index.html by the server-side injector.
const result = await build({
    entryPoints: ['src/index.ts'],
    bundle: true,
    format: 'iife',
    target: ['es2020'],
    platform: 'browser',
    legalComments: 'none',
    define: { __BUILD_ID__: JSON.stringify(BUILD_ID_PLACEHOLDER) },
    outfile: '../Jellyfin.Plugin.GaplessPlayer/Web/gaplessPlayer.js',
    write: false
});

// A hash of the bundle tells a local test build from a released one; it is
// the same for the same sources, so rebuilding a commit changes nothing. The
// release version comes from the server at runtime: the bundle is rebuilt
// before the version bump.
const [output] = result.outputFiles;
const buildId = createHash('sha256').update(output.text).digest('hex').slice(0, 12);
writeFileSync(output.path, output.text.replaceAll(BUILD_ID_PLACEHOLDER, buildId));

console.log('Built gaplessPlayer.js');
