import { describe, expect, it } from 'bun:test';
import { percentToDbm } from '../src/protocol.js';
import { parseNetsh, parseNmcli, parseSystemProfiler } from '../src/scan.js';

const NETSH_EN = `
Interface name : Wi-Fi
There are 3 networks currently visible.

SSID 1 : HomeNet_2.4G
    Network type            : Infrastructure
    Authentication          : WPA2-Personal
    Encryption              : CCMP
    BSSID 1                 : d8:47:32:00:00:01
         Signal             : 31%
         Radio type         : 802.11n
         Band               : 2.4 GHz
         Channel            : 5
         Bss Load:
             Connected Stations:         2
             Channel Utilization:        20 (7 %)
             Medium Available Capacity:  31250 (1000000 us/s)
         QoS MSCS Supported    : 0
         QoS Map Supported     : 0
         Basic rates (Mbps) : 1 2 5.5 11
         Other rates (Mbps) : 6 9 12 18 24 36 48 54
    BSSID 2                 : d8:47:32:00:00:02
         Signal             : 60%
         Radio type         : 802.11ac
         Band               : 5 GHz
         Channel            : 36

SSID 2 : Phone
    Network type            : Infrastructure
    Authentication          : WPA3-Personal
    Encryption              : CCMP
    BSSID 1                 : 80:ae:3c:00:00:03
         Signal             : 84%
         Radio type         : 802.11ax
         Band               : 5 GHz
         Channel            : 64

SSID 3 :
    Network type            : Infrastructure
    Authentication          : WPA2-Personal
    Encryption              : CCMP
    BSSID 1                 : 11:22:33:44:55:66
         Signal             : 99%
         Channel            : 1
`;

// French Windows: translated labels, no Band line, "Ouvrir" for an open network.
const NETSH_FR = `
Nom de l'interface : Wi-Fi
Il existe actuellement 2 réseaux visibles.

SSID 1 : Café Wifi
    Type de réseau          : Infrastructure
    Authentification        : Ouvrir
    Chiffrement             : Aucun
    BSSID 1                 : aa:bb:cc:dd:ee:01
         Signal             : 70%
         Type de radio      : 802.11n
         Canal              : 11
         Taux de base (Mbits/s) : 1 2 5.5 11

SSID 2 : Maison
    Type de réseau          : Infrastructure
    Authentification        : WPA2 - Personnel
    Chiffrement             : CCMP
    BSSID 1                 : aa:bb:cc:dd:ee:02
         Signal             : 100%
         Type de radio      : 802.11ac
         Canal              : 44
`;

describe('netsh', () => {
  it('reads networks, one entry per access point, strongest first', () => {
    expect(parseNetsh(NETSH_EN)).toEqual([
      { ssid: 'Phone', bssid: '80:AE:3C:00:00:03', rssi: -58, channel: 64, secured: true },
      { ssid: 'HomeNet_2.4G', bssid: 'D8:47:32:00:00:02', rssi: -70, channel: 36, secured: true },
      { ssid: 'HomeNet_2.4G', bssid: 'D8:47:32:00:00:01', rssi: -84, channel: 5, secured: true },
    ]);
  });

  it('goes by layout, so translated output reads the same', () => {
    expect(parseNetsh(NETSH_FR)).toEqual([
      { ssid: 'Maison', bssid: 'AA:BB:CC:DD:EE:02', rssi: -50, channel: 44, secured: true },
      { ssid: 'Café Wifi', bssid: 'AA:BB:CC:DD:EE:01', rssi: -65, channel: 11, secured: false },
    ]);
  });

  it('handles CRLF and an empty list', () => {
    expect(parseNetsh(NETSH_FR.replace(/\n/g, '\r\n'))).toHaveLength(2);
    expect(parseNetsh('Interface name : Wi-Fi\nThere are 0 networks currently visible.\n')).toEqual([]);
  });
});

describe('nmcli', () => {
  it('splits terse fields on unescaped colons', () => {
    const text = [
      'Home\\:Net:AA\\:BB\\:CC\\:00\\:00\\:01:72:6:WPA2',
      'Open Cafe:AA\\:BB\\:CC\\:00\\:00\\:02:40:11:',
      'Old:AA\\:BB\\:CC\\:00\\:00\\:03:90:1:--',
      ':AA\\:BB\\:CC\\:00\\:00\\:04:99:1:WPA2',
    ].join('\n');
    expect(parseNmcli(text)).toEqual([
      { ssid: 'Old', bssid: 'AA:BB:CC:00:00:03', rssi: -55, channel: 1, secured: false },
      { ssid: 'Home:Net', bssid: 'AA:BB:CC:00:00:01', rssi: -64, channel: 6, secured: true },
      { ssid: 'Open Cafe', bssid: 'AA:BB:CC:00:00:02', rssi: -80, channel: 11, secured: false },
    ]);
  });
});

describe('system_profiler', () => {
  it('reads the joined network and the others, skipping redacted names', () => {
    const text = JSON.stringify({
      SPAirPortDataType: [
        {
          spairport_airport_interfaces: [
            {
              _name: 'en0',
              spairport_current_network_information: {
                _name: 'Home',
                spairport_network_channel: '36 (5GHz, 80MHz)',
                spairport_security_mode: 'spairport_security_mode_wpa2_personal',
                spairport_signal_noise: '-52 dBm / -93 dBm',
              },
              spairport_airport_other_local_wireless_networks: [
                { _name: 'Cafe', spairport_network_channel: 11, spairport_security_mode: 'spairport_security_mode_none', spairport_signal_noise: '-75 dBm / -90 dBm' },
                { _name: '<redacted>', spairport_signal_noise: '-40 dBm / -90 dBm' },
              ],
            },
          ],
        },
      ],
    });
    expect(parseSystemProfiler(text)).toEqual([
      { ssid: 'Home', rssi: -52, channel: 36, secured: true },
      { ssid: 'Cafe', rssi: -75, channel: 11, secured: false },
    ]);
  });
});

it('maps percent to dBm as Windows does', () => {
  expect([0, 31, 84, 100, 120].map(percentToDbm)).toEqual([-100, -84, -58, -50, -50]);
});
