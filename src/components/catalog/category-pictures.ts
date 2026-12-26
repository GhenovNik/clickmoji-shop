/// <reference types="next/image-types/global" />
import Vegetables from '../../../docs/emoji-batches/age-1919/normalized/batch-age-1919-categories-001-1.webp';
import Fruits from '../../../docs/emoji-batches/age-1919/normalized/batch-age-1919-categories-001-2.webp';
import Dairy from '../../../docs/emoji-batches/age-1919/normalized/batch-age-1919-categories-001-3.webp';
import BreadBakery from '../../../docs/emoji-batches/age-1919/normalized/batch-age-1919-categories-001-4.webp';
import Meat from '../../../docs/emoji-batches/age-1919/normalized/batch-age-1919-categories-001-5.webp';
import CannedReadyFood from '../../../docs/emoji-batches/age-1919/normalized/batch-age-1919-categories-001-6.webp';
import HouseholdChemicals from '../../../docs/emoji-batches/age-1919/normalized/batch-age-1919-categories-001-7.webp';
import HomeGoods from '../../../docs/emoji-batches/age-1919/normalized/batch-age-1919-categories-001-8.webp';
import Pharmacy from '../../../docs/emoji-batches/age-1919/normalized/batch-age-1919-categories-001-9.webp';
import Cosmetics from '../../../docs/emoji-batches/age-1919/normalized/batch-age-1919-categories-002-1.webp';
import Sweets from '../../../docs/emoji-batches/age-1919/normalized/batch-age-1919-categories-002-2.webp';
import Frozen from '../../../docs/emoji-batches/age-1919/normalized/batch-age-1919-categories-002-3.webp';
import BabyFood from '../../../docs/emoji-batches/age-1919/normalized/batch-age-1919-categories-002-4.webp';
import PetFood from '../../../docs/emoji-batches/age-1919/normalized/batch-age-1919-categories-002-5.webp';
import Beverages from '../../../docs/emoji-batches/age-1919/normalized/batch-age-1919-categories-002-6.webp';
import GrainsPasta from '../../../docs/emoji-batches/age-1919/normalized/batch-age-1919-categories-002-7.webp';
import NutsDriedFruits from '../../../docs/emoji-batches/age-1919/normalized/batch-age-1919-categories-002-8.webp';
import OilsSauces from '../../../docs/emoji-batches/age-1919/normalized/batch-age-1919-categories-002-9.webp';
import FishSeafood from '../../../docs/emoji-batches/age-1919/normalized/batch-age-1919-categories-003-1.webp';
import Automotive from '../../../docs/emoji-batches/age-2039-sections/normalized/batch-age-2039-sections-001-1.webp';
import GardenYard from '../../../docs/emoji-batches/age-2039-sections/normalized/batch-age-2039-sections-001-2.webp';
import HolidaysParties from '../../../docs/emoji-batches/age-2039-sections/normalized/batch-age-2039-sections-001-3.webp';
import SportsFitness from '../../../docs/emoji-batches/age-2039-sections/normalized/batch-age-2039-sections-001-4.webp';

// Use the catalogue field, independent of display language, order and database IDs.
const pictures = new Map([
  ['Vegetables', Vegetables],
  ['Fruits', Fruits],
  ['Dairy', Dairy],
  ['Bread & Bakery', BreadBakery],
  ['Meat', Meat],
  ['Canned & Ready Food', CannedReadyFood],
  ['Household Chemicals', HouseholdChemicals],
  ['Home Goods', HomeGoods],
  ['Pharmacy', Pharmacy],
  ['Cosmetics', Cosmetics],
  ['Sweets', Sweets],
  ['Frozen', Frozen],
  ['Baby Food', BabyFood],
  ['Pet Food', PetFood],
  ['Beverages', Beverages],
  ['Grains & Pasta', GrainsPasta],
  ['Nuts & Dried Fruits', NutsDriedFruits],
  ['Oils & Sauces', OilsSauces],
  ['Fish & Seafood', FishSeafood],
  ['Automotive', Automotive],
  ['Garden & Yard', GardenYard],
  ['Holidays & Parties', HolidaysParties],
  ['Sports & Fitness', SportsFitness],
]);

export function categoryPicture(nameEn?: string | null) {
  return pictures.get(nameEn?.trim() ?? '');
}

// AGE-2088: five former UploadThing objects returned 404 on 2026-12-23.
// Remove this list once the catalogue no longer references these files.
// Match only the old file keys so a replacement from admin wins immediately.
const missingKeys = new Set([
  'XJky9LxgyH013uOurNyBbvMiWPE6cGNuA9azQh0HIRkdm5Le', // Beverages
  'XJky9LxgyH01Jy3Ahvx22u5lKmALrbv891yTwcHxz0Z6dNna', // Grains & Pasta
  'XJky9LxgyH011askBFwuztlyiWXrxwnJBgT07LMVIkbDRU6h', // Nuts & Dried Fruits
  'XJky9LxgyH01oSEtFjqMCxHcDPweEQF3X7UvJOsb4TY6ViKZ', // Oils & Sauces
  'XJky9LxgyH01hXLxaTzFNaquEM28pfiAbKX4rWyC7sJczkvo', // Fish & Seafood
]);

export function isMissingCategoryPicture(url: string) {
  return missingKeys.has(url.split('/').pop() ?? '');
}
