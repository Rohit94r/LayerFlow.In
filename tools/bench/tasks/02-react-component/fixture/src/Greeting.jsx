import { useState } from "react";

export default function Greeting({ name = "there" }) {
  const [waved, setWaved] = useState(false);
  return (
    <div className="greeting">
      <p>Hello, {name}!</p>
      <button type="button" aria-label="wave" onClick={() => setWaved(true)}>
        {waved ? "Waved" : "Wave"}
      </button>
    </div>
  );
}
