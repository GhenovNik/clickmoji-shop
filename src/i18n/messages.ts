import enAccount from './messages/en/account.json';
import enAdmin from './messages/en/admin.json';
import enApi from './messages/en/api.json';
import enAuth from './messages/en/auth.json';
import enCatalog from './messages/en/catalog.json';
import enCommon from './messages/en/common.json';
import enEmail from './messages/en/email.json';
import enFamily from './messages/en/family.json';
import enGuest from './messages/en/guest.json';
import enHistory from './messages/en/history.json';
import enHome from './messages/en/home.json';
import enLegal from './messages/en/legal.json';
import enLists from './messages/en/lists.json';
import enNav from './messages/en/nav.json';
import esAccount from './messages/es/account.json';
import esApi from './messages/es/api.json';
import esAuth from './messages/es/auth.json';
import esCatalog from './messages/es/catalog.json';
import esCommon from './messages/es/common.json';
import esEmail from './messages/es/email.json';
import esFamily from './messages/es/family.json';
import esGuest from './messages/es/guest.json';
import esHistory from './messages/es/history.json';
import esHome from './messages/es/home.json';
import esLegal from './messages/es/legal.json';
import esLists from './messages/es/lists.json';
import esNav from './messages/es/nav.json';
import ruAccount from './messages/ru/account.json';
import ruAdmin from './messages/ru/admin.json';
import ruApi from './messages/ru/api.json';
import ruAuth from './messages/ru/auth.json';
import ruCatalog from './messages/ru/catalog.json';
import ruCommon from './messages/ru/common.json';
import ruEmail from './messages/ru/email.json';
import ruFamily from './messages/ru/family.json';
import ruGuest from './messages/ru/guest.json';
import ruHistory from './messages/ru/history.json';
import ruHome from './messages/ru/home.json';
import ruLegal from './messages/ru/legal.json';
import ruLists from './messages/ru/lists.json';
import ruNav from './messages/ru/nav.json';
import type { Locale } from './config';

// One file per namespace and language, so screens can be translated independently.
// Every dictionary is bundled on the server; a page sends the client only the active one.
const ru = {
  account: ruAccount,
  admin: ruAdmin,
  api: ruApi,
  auth: ruAuth,
  catalog: ruCatalog,
  common: ruCommon,
  email: ruEmail,
  family: ruFamily,
  guest: ruGuest,
  history: ruHistory,
  home: ruHome,
  legal: ruLegal,
  lists: ruLists,
  nav: ruNav,
};

export type Messages = typeof ru;

// Typed against the Russian dictionary: a key missing in English or Spanish fails the build.
const en: Messages = {
  account: enAccount,
  admin: enAdmin,
  api: enApi,
  auth: enAuth,
  catalog: enCatalog,
  common: enCommon,
  email: enEmail,
  family: enFamily,
  guest: enGuest,
  history: enHistory,
  home: enHome,
  legal: enLegal,
  lists: enLists,
  nav: enNav,
};

// Administration has no Spanish: it is always shown in Russian (src/app/admin/layout.tsx).
const es: Messages = {
  account: esAccount,
  admin: ruAdmin,
  api: esApi,
  auth: esAuth,
  catalog: esCatalog,
  common: esCommon,
  email: esEmail,
  family: esFamily,
  guest: esGuest,
  history: esHistory,
  home: esHome,
  legal: esLegal,
  lists: esLists,
  nav: esNav,
};

export const messages: Record<Locale, Messages> = { ru, en, es };
