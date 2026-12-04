/**
 * EIP-712 typed data arrives as JSON (integers as decimal strings). This turns every int/uint field back
 * into a bigint, following the types, so a wallet signs exactly what the server built. Browser-safe.
 */
export interface JsonTypedData {
  domain: { name: string; version: string; chainId: number; verifyingContract: `0x${string}` };
  types: Record<string, { name: string; type: string }[]>;
  primaryType: string;
  message: Record<string, unknown>;
}

function revive(types: JsonTypedData["types"], type: string, value: unknown): unknown {
  const fields = types[type];
  if (fields) {
    const object = (value ?? {}) as Record<string, unknown>;
    return Object.fromEntries(fields.map((f) => [f.name, revive(types, f.type, object[f.name])]));
  }
  if (/^u?int[0-9]*$/.test(type)) return BigInt(value as string | number);
  return value;
}

export function reviveTypedData(data: JsonTypedData) {
  return {
    domain: data.domain,
    types: data.types,
    primaryType: data.primaryType,
    message: revive(data.types, data.primaryType, data.message) as Record<string, unknown>,
  };
}
