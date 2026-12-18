// SISSA — the Southern South America Drought Information System (CRC-SAS). Its web
// services (api.crc-sas.org/ws-api) need HTTP Basic auth; accounts are for CRC-SAS member
// institutions (request: proyecto.sissa@gmail.com). HYDRO_KEY_SISSA holds "user:password".
// Docs: https://github.com/CRC-SAS/web-services-r , https://sissa.crc-sas.org/

import type { SourceDef } from "../types.ts";

const ISO_DATE = "^\\d{4}-\\d{2}-\\d{2}$";

export const sissa: SourceDef = {
  source: "sissa",
  agency: "CRC-SAS (Regional Climate Centre for Southern South America)",
  description:
    "SISSA — drought monitoring for southern South America (Argentina, Bolivia, Brazil, Chile, Paraguay, Uruguay): drought " +
    "index values (SPI, SPEI and others) per weather station, from the CRC-SAS web services.",
  variables: ["drought", "drought index", "spi", "spei", "precipitation"],
  regions: ["South America", "Argentina", "Uruguay", "Paraguay", "Bolivia", "Chile", "Brazil"],
  auth: { in: "basic", hosts: ["api.crc-sas.org"] },
  datatypes: [
    {
      datatype: "drought-indices",
      description:
        "Drought index values (e.g. SPI-1/SPI-3, SPEI) for one WMO station over a date range; the index, time scale and distribution fit are one configuration id.",
      url: "https://api.crc-sas.org/ws-api/indices_sequia_valores/{indice_configuracion_id}/{omm_id}/{fecha_desde}/{fecha_hasta}",
      params: [
        {
          name: "indice_configuracion_id",
          required: true,
          pattern: "^\\d+$",
          example: "43",
          note: "Index configuration id from /indices_sequia_configuraciones (43 = SPI-3 ML fit, 3 = SPI-3 non-parametric, 41 = SPI-1 ML).",
        },
        { name: "omm_id", required: true, pattern: "^\\d+$", example: "87544", note: "WMO station id (87544 Pehuajó, 87585 Buenos Aires)." },
        { name: "fecha_desde", required: true, pattern: ISO_DATE, example: "2018-01-01", note: "Start date, YYYY-MM-DD." },
        { name: "fecha_hasta", required: true, pattern: ISO_DATE, example: "2018-01-31", note: "End date, YYYY-MM-DD." },
      ],
      response: { records: (b) => (Array.isArray(b) ? b : null) },
      doc_url: "https://github.com/CRC-SAS/web-services-r",
    },
  ],
};
