/** @typedef {{ model: string, name: string, owned: string, status: string, surfaces?: string[], note?: string, env?: string, key?: string, pepper?: boolean }} RetailBot */

/** @type {RetailBot[]} */
export const RETAIL_BOTS = [
  {
    model: 'pepper-1',
    name: 'Chipotle Pepper',
    owned: 'chipotle',
    status: 'built-in Amelia adapter via sidecar',
    pepper: true,
    surfaces: [
      'https://amelia.chipotle.com/Amelia/api/init',
      'https://amelia.chipotle.com/Amelia/api/sock/info'
    ]
  },
  {
    model: 'magic-apron-1',
    name: 'Home Depot Magic Apron',
    owned: 'home-depot',
    status: 'relay adapter wired; public Magic Apron assets found, chat path still needs authorized endpoint',
    env: 'HOME_DEPOT_MAGIC_APRON_BASE_URL',
    key: 'HOME_DEPOT_MAGIC_APRON_API_KEY',
    surfaces: [
      'https://assets.thdstatic.com/magic-apron/v3.1.1/magic-apron-loader.js',
      'https://prod2-live-chat.sprinklr.com/api/livechat/handshake/widget/65d48a332e1cd41a769de5c1_app_100699388'
    ],
    note: 'Browser load creates transient anonymous Sprinklr credentials; do not hardcode captured tokens.'
  },
  {
    model: 'beauty-chat-1',
    name: 'Sephora AI Beauty Chat',
    owned: 'sephora',
    status: 'relay adapter wired; page is access-controlled from this environment',
    env: 'SEPHORA_AI_BEAUTY_CHAT_BASE_URL',
    key: 'SEPHORA_AI_BEAUTY_CHAT_API_KEY'
  },
  {
    model: 'rosie-1',
    name: 'Nordstrom Rosie',
    owned: 'nordstrom',
    status: 'relay adapter wired; Sierra widget found; needs authorized adapter endpoint',
    env: 'NORDSTROM_ROSIE_BASE_URL',
    key: 'NORDSTROM_ROSIE_API_KEY'
  },
  {
    model: 'mylow-1',
    name: "Lowe's Mylow",
    owned: 'lowes',
    status: 'relay adapter wired; Mylow assets found; needs authorized adapter endpoint',
    env: 'LOWES_MYLOW_BASE_URL',
    key: 'LOWES_MYLOW_API_KEY'
  },
  {
    model: 'billie-1',
    name: 'IKEA Billie',
    owned: 'ikea',
    status: 'relay adapter wired; FAQ/search surfaces found; needs authorized adapter endpoint',
    env: 'IKEA_BILLIE_BASE_URL',
    key: 'IKEA_BILLIE_API_KEY'
  },
  {
    model: 'virtual-agent-1',
    name: 'Expedia Virtual Agent',
    owned: 'expedia',
    status: 'relay adapter wired; VAC assets found; needs authorized adapter endpoint',
    env: 'EXPEDIA_VIRTUAL_AGENT_BASE_URL',
    key: 'EXPEDIA_VIRTUAL_AGENT_API_KEY'
  }
];

export const PEPPER_BASE_URL_ENV = 'CHIPOTLE_PEPPER_BASE_URL';
export const DEFAULT_PEPPER_BASE_URL = 'http://127.0.0.1:3000/v1';

