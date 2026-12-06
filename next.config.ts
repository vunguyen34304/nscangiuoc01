import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Chỉ cần khi mở trang bằng địa chỉ IP (vd. xem trên điện thoại). Đổi IP cho đúng máy bạn.
  allowedDevOrigins: ["192.168.43.1"],
  async rewrites() {
    return [
      {
        source: "/api/station",
        destination: "http://nscangiuoc.runasp.net/api/StationData",
      },
    ];
  },
};

export default nextConfig;