import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";

export type ServerAddressScope = "public" | "private";

export interface ServerAddress {
    address: string;
    family: "IPv4" | "IPv6";
    interfaceName: string;
    scope: ServerAddressScope;
}

/** Host virtual interfaces are noise when the panel shares the host network namespace. */
function virtualInterface(name: string): boolean {
    return /^(lo|docker\d*|br-[0-9a-f]+|veth.*|virbr\d*|cni\d*|flannel\.\d+|kube-ipvs\d*)$/i.test(name);
}

function ipv4Private(address: string): boolean {
    const parts = address.split(".").map((part) => Number(part));
    if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
    const [a = 0, b = 0] = parts;
    return (
        a === 10 ||
        a === 127 ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) ||
        (a === 100 && b >= 64 && b <= 127)
    );
}

function normalizedFamily(value: string | number): "IPv4" | "IPv6" | null {
    if (value === "IPv4" || value === 4) return "IPv4";
    if (value === "IPv6" || value === 6) return "IPv6";
    return null;
}

function ipv6LinkLocal(address: string): boolean {
    const firstHextet = address.toLowerCase().split("%", 1)[0]?.split(":", 1)[0] ?? "";
    if (!/^[0-9a-f]{1,4}$/.test(firstHextet)) return false;
    const value = Number.parseInt(firstHextet, 16);
    return value >= 0xfe80 && value <= 0xfebf;
}

function ipv6Private(address: string): boolean {
    const lower = address.toLowerCase();
    return ipv6LinkLocal(address) || lower.startsWith("fc") || lower.startsWith("fd") || lower === "::1";
}

function scopeOf(family: "IPv4" | "IPv6", address: string): ServerAddressScope {
    return family === "IPv4" ? (ipv4Private(address) ? "private" : "public") : ipv6Private(address) ? "private" : "public";
}

function rank(entry: ServerAddress): number {
    if (entry.family === "IPv4" && entry.scope === "public") return 0;
    if (entry.family === "IPv4") return 1;
    if (entry.scope === "public") return 2;
    return 3;
}

/** Non-loopback addresses of the network namespace the panel runs in, most useful first. */
export function collectServerAddresses(interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces()): ServerAddress[] {
    const addresses: ServerAddress[] = [];
    const seen = new Set<string>();
    for (const [interfaceName, entries] of Object.entries(interfaces)) {
        if (!entries || virtualInterface(interfaceName)) continue;
        for (const entry of entries) {
            const family = normalizedFamily(entry.family);
            if (!family || entry.internal) continue;
            const address = entry.address.trim();
            if (!address || (family === "IPv6" && ipv6LinkLocal(address))) continue;
            const scope = scopeOf(family, address);
            const key = `${family}:${address}`;
            if (seen.has(key)) continue;
            seen.add(key);
            addresses.push({ address, family, interfaceName, scope });
        }
    }
    return addresses.sort((a, b) => rank(a) - rank(b) || a.address.localeCompare(b.address));
}
