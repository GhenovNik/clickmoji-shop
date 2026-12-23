// What the command tells the scenario about its run.
export type Journey = {
  origin: string;
  mark: string;
  out: string;
  scratch: string;
  refused: string;
  breakStep: string | null;
};

const text = process.env.SHOPPER_JOURNEY;
if (!text) throw new Error('Start this scenario with: npm run shopper-journey');
export const journey = JSON.parse(text) as Journey;
