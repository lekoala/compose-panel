import { describe, expect, test } from "bun:test";
import type { NetworkInterfaceInfo } from "node:os";
import { collectServerAddresses } from "../src/server-addresses.ts";

function iface(fields: Partial<{ address: string; family: string | number; internal: boolean }>) {
    return {
        address: "192.0.2.10",
        netmask: "255.255.255.0",
        family: "IPv4",
        mac: "00:00:00:00:00:00",
        internal: false,
        cidr: null,
        scopeid: 0,
        ...fields,
    } as NetworkInterfaceInfo;
}

describe("server address collection", () => {
    test("keeps non-loopback host addresses, hides virtual Docker interfaces and sorts useful IPv4 first", () => {
        const addresses = collectServerAddresses({
            docker0: [iface({ address: "172.17.0.1" })],
            "br-abcdef123456": [iface({ address: "172.18.0.1" })],
            vethabc123: [iface({ address: "169.254.1.1" })],
            ens3: [
                iface({ address: "192.168.1.20" }),
                iface({ address: "203.0.113.10" }),
                iface({ address: "2001:db8::10", family: "IPv6" }),
                iface({ address: "fe80::1", family: "IPv6" }),
            ],
            tailscale0: [iface({ address: "100.64.1.2" })],
            lo: [iface({ address: "127.0.0.1", internal: true })],
        });
        expect(addresses.map((entry) => entry.address)).toEqual(["203.0.113.10", "100.64.1.2", "192.168.1.20", "2001:db8::10"]);
        expect(addresses.find((entry) => entry.address === "203.0.113.10")?.scope).toBe("public");
        expect(addresses.find((entry) => entry.address === "100.64.1.2")?.scope).toBe("private");
    });

    test("filters the full IPv6 link-local range, boundaries, uppercase forms and zone suffixes", () => {
        const linkLocal = ["fe80::1", "fe81::1", "fe90::1", "febf::1", "FE80::1", "fe80::1%ens3"].map((address) =>
            iface({ address, family: "IPv6" }),
        );
        const addresses = collectServerAddresses({
            ens3: [...linkLocal, iface({ address: "fec0::1", family: "IPv6" }), iface({ address: "2001:db8::10", family: "IPv6" })],
        });
        expect(addresses.map((entry) => entry.address)).toEqual(["2001:db8::10", "fec0::1"]);
    });

    test("deduplicates repeated addresses and accepts numeric families", () => {
        const addresses = collectServerAddresses({
            eth0: [iface({ address: "198.51.100.20", family: 4 })],
            eth1: [iface({ address: "198.51.100.20", family: 4 })],
        });
        expect(addresses).toHaveLength(1);
        expect(addresses[0]).toMatchObject({ address: "198.51.100.20", family: "IPv4", interfaceName: "eth0" });
    });
});
