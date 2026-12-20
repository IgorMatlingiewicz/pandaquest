import Module from 'node:module';

/*
 * The generated Prisma client (src/generated) imports its own files with a
 * ".js" ending, while they are ".ts" files here. Jest maps them the same way
 * (moduleNameMapper in package.json); ts-node gets the mapping from this one
 * hook on module resolution: a relative "./x.js" that is not found is tried
 * again as "./x", which finds "./x.ts".
 */
type ResolveFilename = (
  this: unknown,
  request: string,
  ...rest: unknown[]
) => string;

const internal = Module as unknown as { _resolveFilename: ResolveFilename };
const original = internal._resolveFilename;

/** Node's own resolution; its result checked, as `call` is untyped here. */
function resolveWithNode(
  self: unknown,
  request: string,
  rest: unknown[],
): string {
  const resolved: unknown = original.call(self, request, ...rest);
  if (typeof resolved !== 'string') {
    throw new TypeError(`Unexpected module path for "${request}"`);
  }
  return resolved;
}

internal._resolveFilename = function (
  this: unknown,
  request: string,
  ...rest: unknown[]
): string {
  try {
    return resolveWithNode(this, request, rest);
  } catch (error) {
    if (/^\.{1,2}\/.*\.js$/.test(request)) {
      return resolveWithNode(this, request.slice(0, -3), rest);
    }
    throw error;
  }
};
