import { Link } from 'react-router';

/** Any address no route matches, inside the shell (signed out, ProtectedRoute goes to sign-in first). */
export function NotFound() {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center text-fg-2">
      <h2 className="text-[20px] font-medium text-fg">Page not found</h2>
      <p className="text-[15px]">There's nothing at this address.</p>
      <Link to="/" className="btn-glass mt-2 rounded-pill px-4 py-2 text-[14px]">Go to the planner</Link>
    </div>
  );
}
