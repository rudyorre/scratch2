import Image from "next/image";
import { BackgroundBeams } from "@/components/ui/background-beams";

export default function Home() {
  return (
    <div className="h-screen w-screen rounded-md bg-neutral-950 relative flex flex-col items-center justify-center antialiased">
      <div className="max-w-2xl mx-auto p-4">
        <h1 className="relative z-10 text-4xl md:text-7xl  bg-clip-text text-transparent bg-gradient-to-b from-neutral-200 to-neutral-600  text-center font-sans font-bold">
          Join the HoopHunter Waitlist
        </h1>
        <p></p>
        <p className="text-neutral-500 max-w-lg mx-auto my-2 text-sm text-center relative z-10">
          Welcome to HoopHunter, your ultimate platform for finding and
          organizing pick-up basketball games. Starting in the South Bay,
          we aim to revolutionize the way you play basketball. Whether
          you<div>{"'"}</div>re looking for a quick game or trying to organize
          a tournament, HoopHunter has got you covered. Join our waitlist and
          be the first to experience the game changer.
        </p>
        <div className="flex justify-center">
          <div className="mx-auto relative inline-flex h-12 overflow-hidden rounded-xl p-[1px] focus:outline-none focus:ring-2 focus:ring-slate-400 focus:ring-offset-2 focus:ring-offset-slate-50">
            <span className="absolute inset-[-1000%] animate-[spin_2s_linear_infinite] bg-[conic-gradient(from_90deg_at_50%_50%,#E2CBFF_0%,#393BB2_50%,#E2CBFF_100%)] pointer-events-none" />
            <input
              type="text"
              placeholder="lebron@james.com"
              // className="inline-flex h-full w-full cursor-pointer items-center justify-center rounded-full bg-slate-950 px-3 py-1 text-sm font-medium text-white backdrop-blur-3xl"
              className="h-[46px] text-center rounded-xl focus:ring-2 focus:ring-teal-500 m-auto w-full relative z-10 bg-neutral-950 placeholder:text-neutral-700"
            />
          </div>
        </div>
      </div>
      <BackgroundBeams />
    </div>
  );
}
