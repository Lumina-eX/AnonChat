// @vitest-environment node
import { describe, expect, it } from "vitest";
import { isBlockedAddress, isBlockedHostname } from "@/lib/link-preview/ip";

describe("isBlockedAddress", () => {
  it.each([
    ["0.0.0.0/8", ["0.0.0.0", "0.255.255.255"]],
    ["10/8", ["10.0.0.1", "10.255.255.255"]],
    ["100.64/10", ["100.64.0.1", "100.127.255.254"]],
    ["127/8", ["127.0.0.1", "127.255.0.1"]],
    ["169.254/16", ["169.254.169.254"]],
    ["172.16/12", ["172.16.0.1", "172.31.255.255"]],
    ["192.0.0/24", ["192.0.0.8"]],
    ["192.0.2/24", ["192.0.2.1"]],
    ["192.88.99/24", ["192.88.99.1"]],
    ["192.168/16", ["192.168.1.1"]],
    ["198.18/15", ["198.18.0.1", "198.19.255.255"]],
    ["198.51.100/24", ["198.51.100.7"]],
    ["203.0.113/24", ["203.0.113.9"]],
    ["224/4", ["224.0.0.1", "239.255.255.255"]],
    ["240/4", ["240.0.0.1", "255.255.255.255"]],
  ])("blocks IPv4 %s", (_range, addresses) => {
    for (const address of addresses) expect(isBlockedAddress(address), address).toBe(true);
  });

  it.each([
    ["::/128", "::"],
    ["::1/128", "::1"],
    ["fc00::/7", "fc00::1"],
    ["fc00::/7 (fd)", "fd12:3456::1"],
    ["fe80::/10", "fe80::1"],
    ["fe80::/10 with zone", "fe80::1%eth0"],
    ["ff00::/8", "ff02::1"],
    ["2001:db8::/32", "2001:db8::1"],
    ["100::/64", "100::1"],
  ])("blocks IPv6 %s", (_range, address) => {
    expect(isBlockedAddress(address)).toBe(true);
  });

  it("checks IPv4 addresses embedded in IPv6", () => {
    expect(isBlockedAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isBlockedAddress("::ffff:7f00:1")).toBe(true);
    expect(isBlockedAddress("::ffff:10.1.2.3")).toBe(true);
    expect(isBlockedAddress("::ffff:169.254.169.254")).toBe(true);
    expect(isBlockedAddress("0:0:0:0:0:ffff:192.168.0.1")).toBe(true);
    expect(isBlockedAddress("64:ff9b::10.0.0.1")).toBe(true);
    expect(isBlockedAddress("64:ff9b::7f00:1")).toBe(true);
    expect(isBlockedAddress("::127.0.0.1")).toBe(true);
    expect(isBlockedAddress("[::ffff:127.0.0.1]")).toBe(true);

    expect(isBlockedAddress("::ffff:8.8.8.8")).toBe(false);
    expect(isBlockedAddress("64:ff9b::93.184.216.34")).toBe(false);
  });

  it("allows public addresses", () => {
    for (const address of [
      "8.8.8.8",
      "1.1.1.1",
      "93.184.216.34",
      "172.32.0.1",
      "100.128.0.1",
      "2606:4700:4700::1111",
      "2001:4860:4860::8888",
    ]) {
      expect(isBlockedAddress(address), address).toBe(false);
    }
  });

  it("fails closed for invalid input", () => {
    expect(isBlockedAddress("not-an-ip")).toBe(true);
    expect(isBlockedAddress("")).toBe(true);
    expect(isBlockedAddress("999.1.1.1")).toBe(true);
  });
});

describe("isBlockedHostname", () => {
  it("blocks local hostnames", () => {
    for (const host of [
      "localhost",
      "LOCALHOST",
      "localhost.",
      "api.localhost",
      "printer.local",
      "metadata.google.internal",
      "",
    ]) {
      expect(isBlockedHostname(host), host).toBe(true);
    }
  });

  it("blocks blocked IP literals, including bracketed IPv6", () => {
    expect(isBlockedHostname("127.0.0.1")).toBe(true);
    expect(isBlockedHostname("169.254.169.254")).toBe(true);
    expect(isBlockedHostname("[::1]")).toBe(true);
    expect(isBlockedHostname("[::ffff:7f00:1]")).toBe(true);
  });

  it("allows public hostnames and IP literals", () => {
    expect(isBlockedHostname("example.com")).toBe(false);
    expect(isBlockedHostname("localhost.example.com")).toBe(false);
    expect(isBlockedHostname("8.8.8.8")).toBe(false);
    expect(isBlockedHostname("[2606:4700:4700::1111]")).toBe(false);
  });
});
