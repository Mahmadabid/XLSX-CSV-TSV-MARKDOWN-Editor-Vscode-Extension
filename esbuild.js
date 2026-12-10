const esbuild = require("esbuild");
const fs = require("fs");
const path = require("path");

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

function copyKatexAssets() {
	const katexDistDir = path.dirname(require.resolve('katex/dist/katex.min.css'));
	const targetDir = path.join(__dirname, 'dist', 'md', 'katex');
	const targetFontsDir = path.join(targetDir, 'fonts');
	fs.mkdirSync(targetFontsDir, { recursive: true });
	fs.copyFileSync(path.join(katexDistDir, 'katex.min.css'), path.join(targetDir, 'katex.min.css'));

	const srcFontsDir = path.join(katexDistDir, 'fonts');
	if (fs.existsSync(srcFontsDir)) {
		for (const file of fs.readdirSync(srcFontsDir)) {
			if (file.endsWith('.woff2')) {
				fs.copyFileSync(path.join(srcFontsDir, file), path.join(targetFontsDir, file));
			}
		}
	}
}

/**
 * @type {import('esbuild').Plugin}
 */
const esbuildProblemMatcherPlugin = {
	name: 'esbuild-problem-matcher',

	setup(build) {
		build.onStart(() => {
			console.log('[watch] build started');
		});
		build.onEnd((result) => {
			result.errors.forEach(({ text, location }) => {
				console.error(`✘ [ERROR] ${text}`);
				console.error(`    ${location.file}:${location.line}:${location.column}:`);
			});
			console.log('[watch] build finished');
		});
	},
};

async function main() {
	const extensionCtx = await esbuild.context({
		entryPoints: [
			'src/extension.ts'
		],
		bundle: true,
		format: 'cjs',
		minify: production,
		sourcemap: !production,
		sourcesContent: false,
		platform: 'node',
		outfile: 'dist/extension.js',
		external: ['vscode', '@aws-sdk/client-s3'],
		logLevel: 'silent',
		plugins: [
			/* add to the end of plugins array */
			esbuildProblemMatcherPlugin,
		],
	});

	const webviewCtx = await esbuild.context({
		entryPoints: [
			'src/webviews/md/mdWebview.ts',
			'src/webviews/spreadsheet/spreadsheetWebview.ts'
		],
		bundle: true,
		format: 'iife',
		minify: production,
		sourcemap: !production,
		platform: 'browser',
		outdir: 'dist',
		logLevel: 'silent',
		plugins: [
			esbuildProblemMatcherPlugin,
		],
	});

	if (watch) {
		copyKatexAssets();
		await extensionCtx.watch();
		await webviewCtx.watch();
	} else {
		await extensionCtx.rebuild();
		await webviewCtx.rebuild();
		copyKatexAssets();
		await extensionCtx.dispose();
		await webviewCtx.dispose();
	}
}

main().catch(e => {
	console.error(e);
	process.exit(1);
});
