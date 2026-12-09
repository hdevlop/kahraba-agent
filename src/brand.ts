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
/** The former name, whose install and allowed pages the agent takes over. */
export const LEGACY_NAME = 'espagent';
