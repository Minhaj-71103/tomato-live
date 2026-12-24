import { Type } from 'typebox';

/** Redis GEO indexes latitudes up to about 85 degrees, which covers every city. */
export const PointSchema = Type.Object({
  lat: Type.Number({ minimum: -85, maximum: 85 }),
  lng: Type.Number({ minimum: -180, maximum: 180 }),
});

export const IdParams = Type.Object({ id: Type.String() });
export const bearer = [{ bearerAuth: [] }];
