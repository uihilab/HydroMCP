// Writes src/gdal/catalog.json from the image's own GDAL. Which algorithms are
// listed is decided by hand, in src/gdal/listing.mjs. Run in the image, from
// containers/geo-transform:
//   docker run --rm -v "$PWD:/w" -w /w hydromcp:dev node scripts/gdal-catalog.mjs

import { writeFileSync } from "node:fs";
import { buildCatalog } from "../src/gdal/catalog.mjs";

const catalog = buildCatalog();
writeFileSync(new URL("../src/gdal/catalog.json", import.meta.url), JSON.stringify(catalog, null, 1) + "\n");
console.log(`wrote ${catalog.algorithms.length} algorithms from ${catalog.gdal}`);
