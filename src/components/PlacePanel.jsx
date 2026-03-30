export default function PlacePanel({ place }) {
  if (!place) return null;

  return (
    <div style={{ padding: 16 }}>
      <h2 style={{ marginBottom: 6 }}>{place.displayName || place.name}</h2>
      {place.city && <div>{place.city}</div>}
      {place.location && <div>{place.location}</div>}
      {place.category && <div>{place.category}</div>}
      {place.url && (
        <a href={place.url} target="_blank" rel="noreferrer">
          View on Maps →
        </a>
      )}
    </div>
  );
}
