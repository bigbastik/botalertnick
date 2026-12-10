#include <cstdint>
#include "/home/bigbastik/psotnic-linux/blowfish.h"
#include <cstdio>
#include <cstring>
#include <string>

void gen_ul_seed(unsigned char *out);

static bool goodNick(const std::string &nick) {
  if (nick.empty() || nick == "*" || nick.size() > 30) return false;
  if (!((nick[0] >= 'A' && nick[0] <= 'Z') || (nick[0] >= 'a' && nick[0] <= 'z') || nick[0] == '_' || nick[0] == '[' || nick[0] == '\\' || nick[0] == '`' || nick[0] == '^' || nick[0] == '{' || nick[0] == '|' || nick[0] == '}')) return false;
  for (char c : nick) {
    if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '-' || c == '[' || c == ']' || c == '\\' || c == '`' || c == '^' || c == '{' || c == '|' || c == '}')) return false;
  }
  return true;
}

int main(int argc, char **argv) {
  if (argc != 2) return 2;
  FILE *file = fopen(argv[1], "rb");
  if (!file) return 1;
  char id[8];
  unsigned int version = 0;
  if (fread(id, 1, 8, file) != 8 || fread(&version, 4, 1, file) != 1) return 2;
  unsigned char seed[16];
  gen_ul_seed(seed);
  CBlowFish fish;
  fish.Initialize(seed, 16);
  memset(seed, 0, sizeof seed);

  struct Bot {
    std::string ip;
    std::string nick;
    std::string ident[8];
    std::string host[8];
    int masks = 0;
  };
  // keep insertion order
  std::string order[64];
  Bot bots[64];
  int count = 0;
  auto find = [&](const std::string &handle) -> int {
    for (int i = 0; i < count; i++) if (order[i] == handle) return i;
    return -1;
  };

  std::string line;
  unsigned char in[8], out[8];
  while (fread(in, 1, 8, file) == 8) {
    fish.Decode(in, out, 8);
    for (int i = 0; i < 8; i++) {
      unsigned char c = out[i];
      if (c != '\n' && c != '\0') {
        if (c >= 32 && c < 127 && line.size() < 500) line.push_back((char)c);
        else line.clear();
        continue;
      }
      if (line.rfind("13 ", 0) == 0 && count < 64) {
        std::string field[6];
        int n = 0;
        std::string cur;
        std::string rest = line.substr(3);
        for (size_t k = 0; k <= rest.size() && n < 6; k++) {
          if (k == rest.size() || rest[k] == ' ') {
            field[n++] = cur;
            cur.clear();
          } else cur.push_back(rest[k]);
        }
        if (!field[0].empty() && find(field[0]) < 0) {
          order[count] = field[0];
          bots[count].ip = field[3];
          count++;
        }
      } else if (line.rfind("12 ", 0) == 0) {
        std::string rest = line.substr(3);
        auto sp = rest.find(' ');
        if (sp != std::string::npos) {
          std::string handle = rest.substr(0, sp);
          std::string mask = rest.substr(sp + 1);
          auto cut = mask.find(' ');
          if (cut != std::string::npos) mask = mask.substr(0, cut);
          auto bang = mask.find('!');
          std::string nick = bang == std::string::npos ? "" : mask.substr(0, bang);
          std::string userhost = bang == std::string::npos ? mask : mask.substr(bang + 1);
          auto atp = userhost.find('@');
          std::string ident = atp == std::string::npos ? userhost : userhost.substr(0, atp);
          std::string host = atp == std::string::npos ? "" : userhost.substr(atp + 1);
          int at = find(handle);
          if (at >= 0 && bots[at].nick.empty() && goodNick(nick)) bots[at].nick = nick;
          if (at >= 0 && !ident.empty() && ident != "*" && !host.empty() && host != "*" && bots[at].masks < 8) {
            bool seen = false;
            for (int m = 0; m < bots[at].masks; m++) {
              if (bots[at].ident[m] == ident && bots[at].host[m] == host) seen = true;
            }
            if (!seen) {
              bots[at].ident[bots[at].masks] = ident;
              bots[at].host[bots[at].masks] = host;
              bots[at].masks++;
            }
          }
        }
      }
      line.clear();
    }
  }
  for (int i = 0; i < count; i++) {
    if (bots[i].masks == 0) {
      printf("%s\t%s\t%s\t\t\n", order[i].c_str(), bots[i].ip.c_str(), bots[i].nick.c_str());
      continue;
    }
    for (int m = 0; m < bots[i].masks; m++) {
      printf("%s\t%s\t%s\t%s\t%s\n", order[i].c_str(), bots[i].ip.c_str(), bots[i].nick.c_str(), bots[i].ident[m].c_str(), bots[i].host[m].c_str());
    }
  }
  return 0;
}
