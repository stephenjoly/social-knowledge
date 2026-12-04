/** Render ordinary recommendation prose with clickable HTTPS source links. */
export function RecommendationText({ text }: { text: string }) {
  return <>{text.split(/(https:\/\/[^\s<>"\[\]]+)/g).map((part, index) => {
    if (!part.startsWith("https://")) return part;
    const url = part.replace(/[),.;]+$/, "");
    try {
      const parsed = new URL(url);
      if (parsed.username || parsed.password) return part;
      return <span key={index}><a href={url} target="_blank" rel="noopener noreferrer">{url}</a>{part.slice(url.length)}</span>;
    } catch { return part; }
  })}</>;
}
