/**
 * The agent's names, kept in one place. It started as "espagent", for ESP32 boards alone; it
 * now carries any bridge KahrabaLab's simulated circuits need to this computer.
 */

/** Shown to people: windows, the tray, message boxes. */
export const APP_NAME = 'Kahraba Agent';
/** The command line's name, the npm package's, and the start of the agent's plain-text reply. */
export const COMMAND = 'kahraba-agent';
/** The link a page opens to start it: kahraba://start, kahraba://open. */
export const LINK_SCHEME = 'kahraba';
/** The simulator the agent serves, which its window and tray menu open. */
export const LAB_NAME = 'KahrabaLab';
export const LAB_URL = 'https://kahrabalab.com';
/** The editor in KahrabaLab's fast window, as its own desktop shortcut opens it. */
export const LAB_PATH = '/editor?window=app';
/** KahrabaLab's icon, for that shortcut: the one its editor's Fast window button sends. */
export const LAB_ICON = '/branding/app-icon-192.png';
/** The former name, whose install and allowed pages the agent takes over. */
export const LEGACY_NAME = 'espagent';
