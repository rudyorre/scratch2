import { OrganizationSwitcher, SignInButton, SignOutButton, SignedIn, SignedOut, UserButton } from "@clerk/nextjs";

export const Header = () => {
    return (
        <div className="border-b py-4 bg-gray-50">
            <div className="items-center container mx-auto justify-between flex">
                <div className="flex">
                    <div className="text-xl font-bold">stash</div>
                    <div className="text-xl font-bold text-[#2563eb]">drive</div>
                    <div className="absolute top-3 translate-x-28 text-xs font-bold">[BETA]</div>
                </div>
                <div className="flex gap-2">
                    <OrganizationSwitcher />
                    <UserButton />
                    <SignedOut>
                        <SignInButton mode="modal" />
                    </SignedOut>
                </div>
            </div>
        </div>
    );
}