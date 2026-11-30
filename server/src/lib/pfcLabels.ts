/** Readable names for Plaid's personal finance category taxonomy (primary and detailed codes). */
const PRIMARY: Record<string, string> = {
  INCOME: 'Income', TRANSFER_IN: 'Transfer in', TRANSFER_OUT: 'Transfer out', LOAN_PAYMENTS: 'Loan payments',
  BANK_FEES: 'Bank fees', ENTERTAINMENT: 'Entertainment', FOOD_AND_DRINK: 'Food & drink',
  GENERAL_MERCHANDISE: 'General merchandise', HOME_IMPROVEMENT: 'Home improvement', MEDICAL: 'Medical',
  PERSONAL_CARE: 'Personal care', GENERAL_SERVICES: 'General services', GOVERNMENT_AND_NON_PROFIT: 'Government & non-profit',
  TRANSPORTATION: 'Transportation', TRAVEL: 'Travel', RENT_AND_UTILITIES: 'Rent & utilities', OTHER: 'Other',
};

/** Detailed codes whose derived wording needs a hand. Everything else is derived from the code. */
const DETAILED: Record<string, string> = {
  FOOD_AND_DRINK_FAST_FOOD: 'Fast food',
  FOOD_AND_DRINK_BEER_WINE_AND_LIQUOR: 'Beer, wine & liquor',
  FOOD_AND_DRINK_VENDING_MACHINES: 'Vending machines',
  GENERAL_MERCHANDISE_SUPERSTORES: 'Superstores',
  GENERAL_MERCHANDISE_DEPARTMENT_STORES: 'Department stores',
  GENERAL_MERCHANDISE_CLOTHING_AND_ACCESSORIES: 'Clothing & accessories',
  GENERAL_MERCHANDISE_ELECTRONICS: 'Electronics',
  GENERAL_MERCHANDISE_OTHER_GENERAL_MERCHANDISE: 'Other general merchandise',
  GENERAL_MERCHANDISE_DISCOUNT_STORES: 'Discount stores',
  GENERAL_MERCHANDISE_ONLINE_MARKETPLACES: 'Online marketplaces',
  GENERAL_MERCHANDISE_PET_SUPPLIES: 'Pet supplies',
  GENERAL_MERCHANDISE_SPORTING_GOODS: 'Sporting goods',
  GENERAL_MERCHANDISE_OFFICE_SUPPLIES: 'Office supplies',
  GENERAL_MERCHANDISE_BOOKSTORES_AND_NEWSSTANDS: 'Bookstores & newsstands',
  GENERAL_MERCHANDISE_GIFTS_AND_NOVELTIES: 'Gifts & novelties',
  GENERAL_MERCHANDISE_TOBACCO_AND_VAPE: 'Tobacco & vape',
  TRANSPORTATION_GAS: 'Gas',
  TRANSPORTATION_PARKING: 'Parking',
  TRANSPORTATION_TOLLS: 'Tolls',
  TRANSPORTATION_PUBLIC_TRANSIT: 'Public transit',
  TRANSPORTATION_TAXIS_AND_RIDE_SHARES: 'Taxis & ride shares',
  TRANSPORTATION_BIKES_AND_SCOOTERS: 'Bikes & scooters',
  TRANSPORTATION_OTHER_TRANSPORTATION: 'Other transportation',
  FOOD_AND_DRINK_GROCERIES: 'Groceries',
  FOOD_AND_DRINK_RESTAURANT: 'Restaurant',
  FOOD_AND_DRINK_COFFEE: 'Coffee',
  FOOD_AND_DRINK_OTHER_FOOD_AND_DRINK: 'Other food & drink',
  RENT_AND_UTILITIES_GAS_AND_ELECTRICITY: 'Gas & electricity',
  RENT_AND_UTILITIES_INTERNET_AND_CABLE: 'Internet & cable',
  RENT_AND_UTILITIES_SEWAGE_AND_WASTE_MANAGEMENT: 'Sewage & waste management',
  RENT_AND_UTILITIES_TELEPHONE: 'Telephone',
  RENT_AND_UTILITIES_WATER: 'Water',
  RENT_AND_UTILITIES_RENT: 'Rent',
  RENT_AND_UTILITIES_OTHER_UTILITIES: 'Other utilities',
  MEDICAL_PHARMACIES_AND_SUPPLEMENTS: 'Pharmacies & supplements',
  MEDICAL_EYE_CARE: 'Eye care',
  MEDICAL_DENTAL_CARE: 'Dental care',
  MEDICAL_NURSING_CARE: 'Nursing care',
  MEDICAL_PRIMARY_CARE: 'Primary care',
  MEDICAL_VETERINARY_SERVICES: 'Veterinary services',
  MEDICAL_OTHER_MEDICAL: 'Other medical',
  PERSONAL_CARE_GYMS_AND_FITNESS_CENTERS: 'Gyms & fitness centers',
  PERSONAL_CARE_HAIR_AND_BEAUTY: 'Hair & beauty',
  PERSONAL_CARE_LAUNDRY_AND_DRY_CLEANING: 'Laundry & dry cleaning',
  LOAN_PAYMENTS_CREDIT_CARD_PAYMENT: 'Credit card payment',
  LOAN_PAYMENTS_CAR_PAYMENT: 'Car payment',
  LOAN_PAYMENTS_MORTGAGE_PAYMENT: 'Mortgage payment',
  LOAN_PAYMENTS_STUDENT_LOAN_PAYMENT: 'Student loan payment',
  LOAN_PAYMENTS_PERSONAL_LOAN_PAYMENT: 'Personal loan payment',
  INCOME_WAGES: 'Wages',
  INCOME_DIVIDENDS: 'Dividends',
  INCOME_INTEREST_EARNED: 'Interest earned',
  INCOME_RETIREMENT_PENSION: 'Retirement pension',
  INCOME_TAX_REFUND: 'Tax refund',
  INCOME_UNEMPLOYMENT: 'Unemployment',
  INCOME_OTHER_INCOME: 'Other income',
  TRANSFER_IN_ACCOUNT_TRANSFER: 'Account transfer',
  TRANSFER_OUT_ACCOUNT_TRANSFER: 'Account transfer',
  TRANSFER_IN_DEPOSIT: 'Deposit',
  TRANSFER_IN_CASH_ADVANCES_AND_LOANS: 'Cash advances & loans',
  TRANSFER_IN_INVESTMENT_AND_RETIREMENT_FUNDS: 'Investment & retirement funds',
  TRANSFER_OUT_INVESTMENT_AND_RETIREMENT_FUNDS: 'Investment & retirement funds',
  TRANSFER_OUT_SAVINGS: 'Savings',
  TRANSFER_OUT_WITHDRAWAL: 'Withdrawal',
  BANK_FEES_ATM_FEES: 'ATM fees',
  BANK_FEES_FOREIGN_TRANSACTION_FEES: 'Foreign transaction fees',
  BANK_FEES_INSUFFICIENT_FUNDS: 'Insufficient funds',
  BANK_FEES_INTEREST_CHARGE: 'Interest charge',
  BANK_FEES_OVERDRAFT_FEES: 'Overdraft fees',
  BANK_FEES_OTHER_BANK_FEES: 'Other bank fees',
  GOVERNMENT_AND_NON_PROFIT_DONATIONS: 'Donations',
  GOVERNMENT_AND_NON_PROFIT_GOVERNMENT_DEPARTMENTS_AND_AGENCIES: 'Government departments & agencies',
  GOVERNMENT_AND_NON_PROFIT_TAX_PAYMENT: 'Tax payment',
  GOVERNMENT_AND_NON_PROFIT_OTHER_GOVERNMENT_AND_NON_PROFIT: 'Other government & non-profit',
  TRAVEL_FLIGHTS: 'Flights',
  TRAVEL_LODGING: 'Lodging',
  TRAVEL_RENTAL_CARS: 'Rental cars',
  TRAVEL_OTHER_TRAVEL: 'Other travel',
  ENTERTAINMENT_TV_AND_MOVIES: 'TV & movies',
  ENTERTAINMENT_MUSIC_AND_AUDIO: 'Music & audio',
  ENTERTAINMENT_CASINOS_AND_GAMBLING: 'Casinos & gambling',
  ENTERTAINMENT_SPORTING_EVENTS_AMUSEMENT_PARKS_AND_MUSEUMS: 'Sporting events, amusement parks & museums',
  ENTERTAINMENT_VIDEO_GAMES: 'Video games',
  ENTERTAINMENT_OTHER_ENTERTAINMENT: 'Other entertainment',
  HOME_IMPROVEMENT_HARDWARE: 'Hardware',
  HOME_IMPROVEMENT_REPAIR_AND_MAINTENANCE: 'Repair & maintenance',
  HOME_IMPROVEMENT_FURNITURE: 'Furniture',
  HOME_IMPROVEMENT_SECURITY: 'Security',
  HOME_IMPROVEMENT_OTHER_HOME_IMPROVEMENT: 'Other home improvement',
  GENERAL_SERVICES_ACCOUNTING_AND_FINANCIAL_PLANNING: 'Accounting & financial planning',
  GENERAL_SERVICES_AUTOMOTIVE: 'Automotive',
  GENERAL_SERVICES_CHILDCARE: 'Childcare',
  GENERAL_SERVICES_CONSULTING_AND_LEGAL: 'Consulting & legal',
  GENERAL_SERVICES_EDUCATION: 'Education',
  GENERAL_SERVICES_INSURANCE: 'Insurance',
  GENERAL_SERVICES_POSTAGE_AND_SHIPPING: 'Postage & shipping',
  GENERAL_SERVICES_STORAGE: 'Storage',
  GENERAL_SERVICES_OTHER_GENERAL_SERVICES: 'Other general services',
};

const titleCase = (code: string) => {
  const w = code.toLowerCase().split('_').filter(Boolean).join(' ');
  return w.charAt(0).toUpperCase() + w.slice(1);
};

export function pfcPrimaryLabel(primary?: string | null): string | null {
  const p = (primary ?? '').toUpperCase();
  return p ? PRIMARY[p] ?? titleCase(p) : null;
}

/** "Gas" for TRANSPORTATION_GAS. Unknown codes: the code without its primary prefix, title-cased. */
export function pfcDetailedLabel(detailed?: string | null, primary?: string | null): string | null {
  const d = (detailed ?? '').toUpperCase();
  if (!d) return null;
  if (DETAILED[d]) return DETAILED[d];
  const p = (primary ?? '').toUpperCase();
  return titleCase(p && d.startsWith(`${p}_`) ? d.slice(p.length + 1) : d);
}

/** "Transportation › Gas" (or just the primary when there is no detail, or the detail when it equals the primary). */
export function pfcPath(primary?: string | null, detailed?: string | null): string | null {
  const a = pfcPrimaryLabel(primary);
  const b = pfcDetailedLabel(detailed, primary);
  return a && b && a !== b ? `${a} › ${b}` : a ?? b;
}

export function confidenceLabel(c?: string | null): string | null {
  switch ((c ?? '').toUpperCase()) {
    case 'VERY_HIGH': return 'Very high confidence';
    case 'HIGH': return 'High confidence';
    case 'MEDIUM': return 'Medium confidence';
    case 'LOW': return 'Low confidence';
    case 'UNKNOWN': return null;
    default: return c ? titleCase(c) + ' confidence' : null;
  }
}
