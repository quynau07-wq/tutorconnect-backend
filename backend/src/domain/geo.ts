export type Point = { latitude: number; longitude: number; accuracy?: 'ward' };
type Data = Record<string, any>;
export function point(value: any): Point | null {
  if (value == null) return null;
  const { latitude, longitude } = value;
  if (
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude) ||
    Math.abs(latitude) > 90 ||
    Math.abs(longitude) > 180
  )
    throw Error('Tọa độ không hợp lệ.');
  return value.accuracy === 'ward' ? { latitude, longitude, accuracy: 'ward' } : { latitude, longitude };
}
export function proximity(a: any, b: any, radius?: unknown) {
  if (!a || !b) return {};
  const rad = Math.PI / 180;
  const h =
    Math.sin(((a.latitude - b.latitude) * rad) / 2) ** 2 +
    Math.cos(a.latitude * rad) *
      Math.cos(b.latitude * rad) *
      Math.sin(((a.longitude - b.longitude) * rad) / 2) ** 2;
  const km = 12742 * Math.asin(Math.sqrt(Math.min(1, h)));
  if (!Number.isFinite(km)) return {};
  return {
    ...((a.accuracy === 'ward' || b.accuracy === 'ward') && { areaEstimate: true }),
    distanceKm: km === 0 && (a.accuracy === 'ward' || b.accuracy === 'ward') ? 0 : Math.max(0.1, Math.round(km * 10) / 10),
    ...(Number(radius) > 0 && { withinRadius: km <= Number(radius) }),
  };
}
export function area(location: unknown) {
  const parts = String(location || '')
    .split(',')
    .map(s => s.trim());
  return (
    parts
      .slice(-2)
      .filter(
        s =>
          /^(phường|xã|đặc khu|tỉnh|thành phố|quận|huyện)\s+/iu.test(s) &&
          s.length <= 65,
      )
      .join(', ') || 'Học trực tiếp'
  );
}
export function tutorJob(data: Data, profile?: Data) {
  const { coordinates, location, ...job } = data;
  if (job.learningMode === 'ONLINE') return { ...job, location: '' };
  return {
    ...job,
    location: area(location),
    ...proximity(profile?.coordinates, coordinates, profile?.travelRadius),
  };
}
export function matched(c: Data) {
  return (
    [
      'FIRST_SCHEDULED',
      'AWAIT_DECISION',
      'WAIT_BALANCE',
      'ACTIVE',
      'COMPLETED',
    ].includes(c.status) &&
    (!c.tutorConsent || c.tutorConsent === 'ACCEPTED')
  );
}
