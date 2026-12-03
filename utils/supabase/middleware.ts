import { type NextRequest, NextResponse } from "next/server";

export const createClient = (request: NextRequest) => {
  // Customer and Admin auth use fast HTTP-only session cookies directly
  // without making blocking external network calls on every request.
  return NextResponse.next({
    request: {
      headers: request.headers,
    },
  });
};
