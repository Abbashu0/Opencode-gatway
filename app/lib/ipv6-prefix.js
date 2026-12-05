'use strict';
const net = require('node:net');

function prefix56(address) {
  if (net.isIP(address) !== 6) throw new Error('Invalid IPv6 address');
  // URL canonicalizes compressed, padded and IPv4-mapped representations.
  const canonical = new URL('http://[' + address + ']/').hostname.slice(1, -1);
  const halves = canonical.split('::');
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves[1] ? halves[1].split(':') : [];
  const groups = halves.length === 2
    ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right]
    : left;
  if (groups.length !== 8) throw new Error('Invalid IPv6 address');
  return groups.slice(0, 4).map((part, index) => {
    const value = parseInt(part, 16);
    return index === 3 ? value & 0xff00 : value;
  });
}

function samePrefix56(a, b) {
  const first = prefix56(a), second = prefix56(b);
  return first.every((value, index) => value === second[index]);
}

module.exports = { samePrefix56 };
