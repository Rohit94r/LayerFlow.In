import Counter from "./Counter.jsx";
import Greeting from "./Greeting.jsx";

export default function App() {
  return (
    <main>
      <h1>Bench app</h1>
      <Greeting name="Ada" />
      <Counter initial={5} />
    </main>
  );
}
