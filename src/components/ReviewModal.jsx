export default function ReviewModal({ open, onClose }) {
  if (!open) return null;

  return (
    <div style={{
      position: "fixed",
      inset: 0,
      background: "rgba(0,0,0,0.4)",
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      zIndex: 2000
    }}>
      <div style={{
        background: "white",
        padding: 20,
        borderRadius: 12,
        width: 300
      }}>
        <h3>Add Review (Coming Soon)</h3>
        <button onClick={onClose}>Close</button>
      </div>
    </div>
  );
}
