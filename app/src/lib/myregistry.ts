import { inferKnownCategorySlug } from "./mcp";

const NAME_TO_DOMAIN: Record<string, string> = {
  amazon: "amazon.com",
  target: "target.com",
  walmart: "walmart.com",
  "urban outfitters": "urbanoutfitters.com",
  dsw: "dsw.com",
  nike: "nike.com",
  ulta: "ulta.com",
  sephora: "sephora.com",
  "best buy": "bestbuy.com",
  "old navy": "oldnavy.gap.com",
  gap: "gap.com",
  "dick's sporting goods": "dickssportinggoods.com",
};

function cleanHost(host: string): string {
  return host.toLowerCase().replace(/^www\./, "");
}

function hostFromRedirect(location: string): string | null {
  try {
    const loc = new URL(location);
    for (const [, value] of loc.searchParams) {
      if (/^https?:\/\//i.test(value)) {
        try {
          return cleanHost(new URL(value).hostname);
        } catch {
          // continue checking other params
        }
      }
    }
    return cleanHost(loc.hostname);
  } catch {
    return null;
  }
}

const domainCache = new Map<string, { domain: string | null; via: string | null }>();

export async function resolveGiftDomain(gift: {
  giftId?: number | string;
  giftUrl?: string;
  websiteDisplayName?: string;
}): Promise<{ domain: string | null; via: string | null }> {
  const cacheKey = String(gift.giftId ?? gift.giftUrl ?? gift.websiteDisplayName ?? "");
  if (cacheKey && domainCache.has(cacheKey)) {
    return domainCache.get(cacheKey)!;
  }

  let domain: string | null = null;
  let via: string | null = null;

  if (gift.giftUrl) {
    try {
      const url = new URL(gift.giftUrl);
      if (url.protocol !== "https:" || !/(^|\.)myregistry\.com$/i.test(url.host) ||
          url.username || url.password) throw new Error("Invalid registry link");
      const res = await fetch(url, {
        redirect: "manual",
        signal: AbortSignal.timeout(3500),
        headers: { "User-Agent": "GiftProof-KidsRegistry/0.1" },
      });
      const location = res.headers.get("location");
      if (location) {
        const extracted = hostFromRedirect(location);
        if (extracted && !extracted.includes("myregistry.com")) {
          domain = extracted;
          via = "giftUrl redirect";
        }
      }
    } catch {
      // fall through to display name
    }
  }

  if (!domain) {
    const name = (gift.websiteDisplayName || "").trim();
    if (name.includes(".") && !name.includes(" ")) {
      domain = cleanHost(name);
      via = "websiteDisplayName";
    } else if (NAME_TO_DOMAIN[name.toLowerCase()]) {
      domain = NAME_TO_DOMAIN[name.toLowerCase()];
      via = "store name";
    }
  }

  const out = { domain, via };
  if (cacheKey && domain) domainCache.set(cacheKey, out); // retry a failed lookup next time
  return out;
}

const CATEGORY_METADATA: Record<
  string,
  { question: string; sampleClaim: string; tag: string }
> = {
  "running-shoes": {
    question: "gift for a teen who runs and wants all-day comfort and durability",
    sampleClaim: "More cushioning in a running shoe reduces injury risk.",
    tag: "Running Shoes",
  },
  footwear: {
    question: "gift sneakers or footwear for a teen, comfort and durability",
    sampleClaim: "Suede sneakers are less durable than leather sneakers.",
    tag: "Footwear",
  },
  "skincare-actives": {
    question: "gift skincare or body set for sensitive skin without marketing traps",
    sampleClaim: "Natural skincare ingredients are gentler on sensitive skin.",
    tag: "Skincare",
  },
  electronics: {
    question: "gift electronics for a teen or student, reliability and hidden costs",
    sampleClaim: "Wireless mice have noticeable input lag compared to wired mice.",
    tag: "Electronics",
  },
  headphones: {
    question: "gift headphones for a kid or teen, durability and safe listening",
    sampleClaim: "Active noise cancelling headphones damage hearing more than passive headphones.",
    tag: "Headphones",
  },
  printers: {
    question: "gift photo printer for a teen, running costs and print quality",
    sampleClaim: "Inkjet printers cost more per page than laser printers.",
    tag: "Printers",
  },
  cameras: {
    question: "gift instant camera for a teen, film cost and photo quality",
    sampleClaim: "More megapixels means better photos.",
    tag: "Cameras",
  },
  smartwatches: {
    question: "gift smartwatch for a teen, battery life and tracking accuracy",
    sampleClaim: "Smartwatch calorie counts are accurate.",
    tag: "Smartwatches",
  },
  cookware: {
    question: "gift cookware set for a family, durability and coating safety",
    sampleClaim: "Nonstick pans are unsafe to cook with.",
    tag: "Cookware",
  },
  "standing-desks": {
    question: "gift standing desk for a student, stability and real health benefit",
    sampleClaim: "Standing desks burn significantly more calories than sitting.",
    tag: "Standing Desks",
  },
  "bags-wallets": {
    question: "gift everyday bag for a teen, materials and durability",
    sampleClaim: "Genuine leather is the highest grade of leather.",
    tag: "Bags",
  },
  jewelry: {
    question: "gift earrings for a teen with sensitive ears, plating and allergy risk",
    sampleClaim: "Gold-plated jewelry is safe for people with nickel allergies.",
    tag: "Jewelry",
  },
  "hair-care": {
    question: "gift hair styling product for a teen, hold versus hair health",
    sampleClaim: "Sulfate-free shampoo is better for your hair.",
    tag: "Hair Care",
  },
  toys: {
    question: "durability, repeat play value, and avoiding holiday plastic hype",
    sampleClaim: "Battery-powered talking toys teach language faster than open-ended wooden toys.",
    tag: "Toys",
  },
  "board-games": {
    question: "replay value, setup time, and family coordination for a holiday board game",
    sampleClaim: "Complex strategy board games get played more often by families than short rules-light games.",
    tag: "Board Games",
  },
  "baby-monitors": {
    question: "non-wifi vs wifi baby monitor reliability, night vision, and alert fatigue",
    sampleClaim: "Wi-Fi baby monitors are more reliable than dedicated FHSS monitors.",
    tag: "Baby Monitors",
  },
  "gaming-consoles": {
    question: "closed ecosystem game costs and holiday gift value for a kid or teen",
    sampleClaim: "Digital-only console games are cheaper over time than physical cartridges.",
    tag: "Gaming",
  },
  tablets: {
    question: "durability, storage, and kids usability for a holiday gift tablet",
    sampleClaim: "Budget tablets last just as long with OS updates as flagship tablets.",
    tag: "Tablets",
  },
  mattresses: {
    question: "gift mattress comfort, heat retention, and durability",
    sampleClaim: "Memory foam mattresses sleep hotter than innerspring mattresses.",
    tag: "Mattresses",
  },
  phones: {
    question: "gift phone longevity, camera value, and battery traps for a teen",
    sampleClaim: "More megapixels means better phone photos.",
    tag: "Phones",
  },
};

export function classifyGiftForAxioms(title: string) {
  const slug = inferKnownCategorySlug(title);
  if (slug && CATEGORY_METADATA[slug]) {
    // Sneakers ride on the running-shoes shelf (Axioms' own alias); say so instead of calling them running shoes.
    const isSneaker =
      slug === "running-shoes" && !/running shoe|fresh foam|\brunner\b|hoka|brooks|pegasus/i.test(title);
    const meta = isSneaker
      ? {
          question: "gift sneakers for a teen, comfort and durability",
          sampleClaim: "Suede sneakers are less durable than leather sneakers.",
          tag: "Sneakers · running-shoe research",
        }
      : CATEGORY_METADATA[slug];
    return {
      covered: true,
      categorySlug: slug,
      consultQuestion: meta.question,
      sampleClaim: meta.sampleClaim,
      tag: meta.tag,
    };
  }
  return {
    covered: false,
    categorySlug: undefined,
    consultQuestion: `durability, real value vs marketing hype, and gifting trade-offs for ${title.slice(0, 120)}`,
    sampleClaim: undefined,
    tag: "Charity Wish",
  };
}
