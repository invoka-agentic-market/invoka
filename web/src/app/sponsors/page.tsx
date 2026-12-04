import { redirect } from "next/navigation";

/** Old address of the transparency page; kept so existing links keep working. */
export default function OldAddress() {
  redirect("/transparency");
}
