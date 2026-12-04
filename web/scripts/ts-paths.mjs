// Node resolve hook: maps the app's "@/..." imports (tsconfig paths) to src/....ts,
// so scripts can load server modules such as src/lib/swap.ts with plain Node 22.18+.
const src = new URL("../src/", import.meta.url);

export async function resolve(specifier, context, next) {
  if (specifier.startsWith("@/")) return next(new URL(`${specifier.slice(2)}.ts`, src).href, context);
  return next(specifier, context);
}
